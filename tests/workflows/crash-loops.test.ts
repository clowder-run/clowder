import { createDb } from "@clowder/db";
import {
    clusters,
    type CrashLoops,
    deployments,
    notificationChannels,
    projects,
    resolvedProblems,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import {
    crashingResources,
    nextCrashLoops,
    NO_CRASH_LOOPS,
    podContainerState,
    type SeenContainer,
    watchCrashLoops,
} from "@clowder/workflows/crash-loops";
import { SendCrashNotification } from "@clowder/workflows/jobs";
import { crashNotice } from "@clowder/workflows/notifications/notice";
import { deliverCrashNotification } from "@clowder/workflows/notifications/send";
import { jobs } from "@clowder/workflows/schema";
import { eq, getTableName } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

const minute = 60_000;

const container = (restarts: number, state: SeenContainer["state"] = "running", id = "c1") => ({
    id,
    service: "web",
    restarts,
    state,
});

describe("telling crash loops apart", () => {
    const owners = vi.fn(async () => new Map([["web", "resource"]]));

    type Check = { seen: SeenContainer[]; complete?: boolean };

    /** Checks once a minute, starting from `stored`, and says at which minutes something was told. */
    async function follow(checks: Check[], stored = NO_CRASH_LOOPS) {
        const told: string[] = [];
        let state = stored;

        for (const [index, { seen, complete = true }] of checks.entries()) {
            const check = () => nextCrashLoops(state, seen, index * minute, complete, owners);
            const { next, changes } = await check();

            // Queued before the state is saved, so the same check may queue again.
            expect((await check()).changes).toEqual(changes);
            state = next;

            for (const { crashing } of changes)
                told.push(`${crashing ? "crashing" : "recovered"} at ${index}`);
        }

        return { told, state };
    }

    const times = (count: number, check: Check) => Array.from({ length: count }, () => check);

    const looping = (calmSince: string | null = null): CrashLoops => ({
        restarts: { c1: { count: 9, seen: [] } },
        looping: {
            web: {
                resourceId: "resource",
                since: new Date(0).toISOString(),
                calmSince,
                goneSince: null,
            },
        },
        changed: {},
    });

    afterEach(() => {
        owners.mockReset().mockImplementation(async () => new Map([["web", "resource"]]));
    });

    it("tells once about one that restarts again and again, then once when it's over", async () => {
        const { told, state } = await follow([
            ...[0, 1, 2, 3, 4, 5].map((count) => ({ seen: [container(count, "restarting")] })),
            ...times(20, { seen: [container(5)] }),
        ]);

        // Calm from the check at 6.
        expect(told).toEqual(["crashing at 3", "recovered at 21"]);
        expect(state.looping).toEqual({});
        expect(owners).toHaveBeenCalledTimes(2);
    });

    it("isn't fooled by quick restarts while a machine boots, or by old ones", async () => {
        const booted = times(20, { seen: [container(7)] });

        expect((await follow([{ seen: [container(0)] }, ...booted])).told).toEqual([]);
        expect((await follow(times(3, { seen: [container(120)] }))).told).toEqual([]);
        expect(owners).not.toHaveBeenCalled();
    });

    it("starts over when a deploy replaces the container", async () => {
        const { told } = await follow(
            [1, 2, 3, 4, 5, 6].map((id) => ({ seen: [container(1, "restarting", `c${id}`)] })),
        );

        expect(told).toEqual([]);
    });

    it("ends silently, and for good, when it's stopped or removed", async () => {
        const crashed = [0, 1, 2, 3].map((count) => ({ seen: [container(count, "restarting")] }));

        // It restarted once more right before it was stopped.
        const stopped = await follow([
            ...crashed,
            ...times(4, { seen: [container(4, "stopped")] }),
        ]);

        expect(stopped.told).toEqual(["crashing at 3"]);
        expect(stopped.state.looping).toEqual({});
        // A message that is still on its way is outdated.
        expect(stopped.state.changed.resource).toBe(new Date(4 * minute).toISOString());

        expect(
            (
                await follow(
                    [{ seen: [container(4, "stopped")] }],
                    looping(new Date(0).toISOString()),
                )
            ).told,
        ).toEqual([]);
        expect(await follow(times(17, { seen: [] }), looping())).toMatchObject({
            told: [],
            state: { looping: {} },
        });
    });

    it("doesn't take an outage, or a sibling that's fine, for a recovery", async () => {
        const down = { seen: [container(0, "running", "c2")], complete: false };

        await expect(
            follow(times(40, { seen: [], complete: false }), looping()),
        ).resolves.toMatchObject({ told: [], state: { looping: { web: { calmSince: null } } } });

        // The machine with the broken replica is down for longer than it takes to recover.
        const { told } = await follow(
            [
                ...times(20, down),
                ...times(16, { seen: [container(0), container(0, "running", "c2")] }),
            ],
            looping(),
        );

        expect(told).toEqual(["recovered at 35"]);
    });

    it("isn't over while one of its containers doesn't come up", async () => {
        const { told } = await follow(
            times(30, { seen: [container(9, "restarting"), container(0, "running", "c2")] }),
            looping(),
        );

        expect(told).toEqual([]);
    });

    it("doesn't take one failed listing for the end of a loop", async () => {
        const { told, state } = await follow(
            [
                { seen: [] },
                ...[10, 11, 12, 13].map((count) => ({ seen: [container(count, "restarting")] })),
            ],
            looping(),
        );

        expect(told).toEqual([]);
        expect(state.looping.web).toMatchObject({ goneSince: null });
    });

    it("gives a message a time after the resource's last change", async () => {
        const stopped = new Date(2 * minute).toISOString();

        const { state } = await follow(
            [0, 1, 2, 3].map((count) => ({ seen: [container(count, "restarting")] })),
            { ...NO_CRASH_LOOPS, changed: { resource: stopped } },
        );

        // Its first restart, at 1, was before that.
        expect(state.changed.resource).toBe(stopped);
    });

    it("reads what Kubernetes will do with a container", () => {
        const running = { name: "web", state: { running: {} } };
        const done = { name: "migrate", state: { terminated: { exitCode: 0 } } };

        const pod = (phase: string, deletionTimestamp?: string) => ({
            metadata: { name: "web", uid: "u", deletionTimestamp },
            spec: { containers: [] },
            status: { phase, conditions: [], containerStatuses: [running] },
        });

        expect(podContainerState(pod("Running"), running, false)).toBe("running");
        expect(podContainerState(pod("Running"), done, true)).toBe("running");
        expect(podContainerState(pod("Running"), done, false)).toBe("restarting");
        expect(podContainerState(pod("Failed"), done, true)).toBe("stopped");
        expect(podContainerState(pod("Running", "2026-01-01"), running, false)).toBe("restarting");
    });

    it("tells about a resource once, whatever number of its services loop", async () => {
        owners.mockImplementation(
            async () =>
                new Map([
                    ["web", "resource"],
                    ["worker", "resource"],
                ]),
        );

        const worker = (restarts: number, state: SeenContainer["state"]) => ({
            id: "w1",
            service: "worker",
            restarts,
            state,
        });

        const { told } = await follow([
            ...[0, 1, 2, 3, 4, 5].map((count) => ({
                seen: [
                    container(count, "restarting"),
                    worker(Math.max(0, count - 2), "restarting"),
                ],
            })),
            ...times(20, { seen: [container(5), worker(3, "running")] }),
        ]);

        expect(told).toEqual(["crashing at 3", "recovered at 21"]);
    });

    it("leaves services Clowder didn't deploy alone", async () => {
        owners.mockImplementation(async () => new Map());

        const { told } = await follow(
            [0, 1, 2, 3, 4].map((count) => ({ seen: [container(count, "restarting")] })),
        );

        expect(told).toEqual([]);
    });

    it("keeps when a resource started, after its first loop ends", async () => {
        const at = (minutes: number) => new Date(minutes * minute).toISOString();
        const loop = { resourceId: "resource", goneSince: null };

        const { next } = await nextCrashLoops(
            {
                restarts: {},
                looping: {
                    web: { ...loop, since: at(0), calmSince: at(20) },
                    api: { ...loop, since: at(10), calmSince: null },
                },
                changed: {},
            },
            [container(1), { ...container(1, "restarting", "c2"), service: "api" }],
            40 * minute,
            true,
            owners,
        );

        expect(next.looping).toEqual({ api: expect.objectContaining({ since: at(0) }) });
    });

    it("names a resource once, since its first loop", () => {
        const loop = (since: string) => ({
            resourceId: "r",
            since,
            calmSince: null,
            goneSince: null,
        });

        expect([
            ...crashingResources({
                restarts: {},
                looping: { web: loop("2026-01-02"), db: loop("2026-01-01") },
                changed: {},
            }),
        ]).toEqual([["r", "2026-01-01"]]);
    });
});

it("links to the logs of a resource in its environment", () => {
    vi.stubEnv("APP_URL", "https://clowder.example.com");

    const notice = crashNotice(
        {
            id: "r1",
            name: "web",
            project: { id: "p1", name: "Shop" },
            environment: { id: "e1", name: "Staging" },
            cluster: "prod",
        },
        true,
        new Date(0),
    );

    expect(notice).toMatchObject({
        event: "resource.crashing",
        title: "web keeps restarting",
        url: "https://clowder.example.com/projects/p1/canvas?node=r1&env=e1&tab=logs",
    });
    vi.unstubAllEnvs();
});

describe("watching a cluster", () => {
    const databaseName = `clowder_crash_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    const resourceId = randomUUID();
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let restarts: number | null = 0;
    let state = "restarting";

    const sidecar = createServer((request, response) => {
        if (request.url === "/api/v1/machines") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ items: [{ id: "m1", name: "web-1", state: "Up" }] }));

            return;
        }

        response.writeHead(restarts === null ? 503 : 200, { "content-type": "application/json" });
        response.end(
            JSON.stringify({
                items: [
                    {
                        id: "web",
                        name: "shop-web",
                        containers: [
                            {
                                container: {
                                    Id: "c1",
                                    RestartCount: restarts,
                                    State: { Status: state },
                                },
                            },
                        ],
                    },
                ],
            }),
        );
    });

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });
        // The job store connects by itself.
        vi.stubEnv("DATABASE_URL", url.toString());

        sidecar.listen(0, "127.0.0.1");
        await once(sidecar, "listening");
        // SAFETY: a server listening on a TCP port has an AddressInfo address.
        const { port } = sidecar.address() as AddressInfo;

        const organizationId = await insertUserWithOrganization(
            db,
            "crash-owner",
            "Owner",
            "crash@example.test",
        );

        await db.insert(clusters).values({
            id: clusterId,
            name: "prod",
            organizationId,
            sidecarUrl: `http://127.0.0.1:${port}`,
            sidecarToken: "token",
        });
        await db.insert(projects).values({ id: projectId, name: "Shop", clusterId });
        await db
            .insert(resources)
            .values({ id: resourceId, name: "web", projectId, environmentId: projectId });

        const deploymentId = randomUUID();
        await db.insert(deployments).values({
            id: deploymentId,
            jobId: deploymentId,
            clusterId,
            resourceId,
            name: "DeployResource",
            status: "ready",
            spec: "services:\n  web:\n    image: nginx\n",
        });
        await db.insert(resourceDeploymentInputs).values({ deploymentId, prefix: "shop", env: "" });
        await db.insert(notificationChannels).values({
            id: randomUUID(),
            organizationId,
            name: "Ops",
            type: "webhook",
            config: JSON.stringify({ type: "webhook", url: "https://example.test" }),
            events: ["resource.crashing"],
        });
    }, 60_000);

    afterAll(async () => {
        sidecar.close();
        await globalThis.__clowderJobStoreDispose?.();
        await db?.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin.$client.end();
        vi.unstubAllEnvs();
    });

    it("notifies once, with two workers and a check that failed in between", async () => {
        const { signal } = new AbortController();

        for (const count of [1, 2, null, 3, 4, 5]) {
            restarts = count;
            await Promise.all([watchCrashLoops(db, signal), watchCrashLoops(db, signal)]);
        }

        const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));

        expect(cluster?.crashLoops).toMatchObject({
            restarts: { c1: { count: 5 } },
            looping: { "shop-web": { resourceId } },
        });

        const { rows } = await db.$client.query<{ payload: object }>(
            `SELECT payload FROM "${getTableName(jobs)}" WHERE name = $1`,
            [SendCrashNotification.name],
        );

        expect(rows).toEqual([
            { payload: expect.objectContaining({ resourceId, clusterId, crashing: true }) },
        ]);
    });

    it("keeps a loop that's over, once", async () => {
        const { signal } = new AbortController();
        const [before] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        const kept = { state, restarts };
        const since = new Date(Date.now() - 60 * minute).toISOString();
        const calmSince = new Date(Date.now() - 20 * minute).toISOString();

        await db.update(clusters).set({
            crashLoops: {
                restarts: { c1: { count: 9, seen: [] } },
                looping: { "shop-web": { resourceId, since, calmSince, goneSince: null } },
                changed: {},
            },
        });
        state = "running";
        restarts = 9;
        await Promise.all([watchCrashLoops(db, signal), watchCrashLoops(db, signal)]);

        await expect(db.select().from(resolvedProblems)).resolves.toMatchObject([
            {
                clusterId,
                resourceId,
                problem: null,
                startedAt: new Date(since),
                resolvedAt: new Date(calmSince),
            },
        ]);

        ({ state, restarts } = kept);
        await db.update(clusters).set({ crashLoops: before!.crashLoops });
    });

    it("drops a message about what changed since", async () => {
        const { signal } = new AbortController();
        const [channel] = await db.select().from(notificationChannels);
        const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        const { since } = cluster!.crashLoops!.looping["shop-web"]!;

        const deliver = () =>
            deliverCrashNotification(
                db,
                { clusterId, resourceId, channelId: channel!.id, crashing: true, at: since },
                signal,
            );

        // The channel's address is refused, so only a delivery that is sent fails.
        await db
            .update(notificationChannels)
            .set({ config: JSON.stringify({ type: "webhook", url: "http://127.0.0.1:1" }) });
        await expect(deliver()).rejects.toThrow();

        await db.update(clusters).set({
            crashLoops: { ...NO_CRASH_LOOPS, changed: { [resourceId]: new Date().toISOString() } },
        });
        await expect(deliver()).resolves.toBeUndefined();
    });
});
