import { createDb } from "@clowder/db";
import {
    clusters,
    type CrashLoops,
    deployments,
    notificationChannels,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import {
    crashingResources,
    nextCrashLoops,
    type SeenContainer,
    watchCrashLoops,
} from "@clowder/workflows/crash-loops";
import { SendCrashNotification } from "@clowder/workflows/jobs";
import { crashNotice } from "@clowder/workflows/notifications/notice";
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

    /** Checks once a minute, starting from `stored`, and says at which minutes something was told. */
    async function follow(
        checks: SeenContainer[][],
        stored: CrashLoops = { restarts: {}, looping: {} },
        complete = false,
    ) {
        const told: string[] = [];
        let state = stored;

        for (const [index, seen] of checks.entries()) {
            const { next, crashing, recovered } = await nextCrashLoops(
                state,
                seen,
                index * minute,
                complete,
                owners,
            );

            state = next;

            if (crashing.length) told.push(`crashing at ${index}`);

            if (recovered.length) told.push(`recovered at ${index}`);
        }

        return { told, state };
    }

    const looping: CrashLoops = {
        restarts: { c1: { count: 9, seen: [] } },
        looping: {
            web: {
                resourceId: "resource",
                since: new Date(0).toISOString(),
                lastAt: new Date(0).toISOString(),
            },
        },
    };

    afterEach(() => {
        owners.mockClear();
    });

    it("tells once about one that restarts again and again, then once when it's over", async () => {
        const quiet = Array.from({ length: 20 }, () => [container(6)]);

        const { told, state } = await follow([
            [container(0)],
            ...[1, 2, 3, 4, 5, 6].map((count) => [container(count, "restarting")]),
            ...quiet,
        ]);

        // The first count may be old, so three more have to follow it. The last restart is at 6.
        expect(told).toEqual(["crashing at 4", "recovered at 21"]);
        expect(state.looping).toEqual({});
        expect(owners).toHaveBeenCalledTimes(1);
    });

    it("isn't fooled by quick restarts while a machine boots, or by old ones", async () => {
        const booted = Array.from({ length: 20 }, () => [container(7)]);

        await expect(follow([[container(0)], ...booted])).resolves.toMatchObject({ told: [] });
        await expect(follow([[container(120)], [container(120)]])).resolves.toMatchObject({
            told: [],
        });
        expect(owners).not.toHaveBeenCalled();
    });

    it("starts over when a deploy replaces the container", async () => {
        const { told } = await follow(
            [1, 2, 3, 4, 5, 6].map((count) => [container(1, "restarting", `c${count}`)]),
        );

        expect(told).toEqual([]);
    });

    it("says nothing when it's stopped", async () => {
        const { told, state } = await follow([[container(9, "stopped")]], looping);

        expect(told).toEqual([]);
        expect(state.looping).toEqual({});
    });

    it("isn't over while its machine is down", async () => {
        const gone = Array.from({ length: 30 }, () => []);

        await expect(follow(gone, looping)).resolves.toMatchObject({
            told: [],
            state: { looping: looping.looping },
        });
        // Kubernetes lists every pod, so there it was removed.
        await expect(follow([[]], looping, true)).resolves.toMatchObject({
            told: [],
            state: { looping: {} },
        });
        owners.mockResolvedValueOnce(new Map());
        await expect(follow([[]], looping)).resolves.toMatchObject({
            told: [],
            state: { looping: {} },
        });
    });

    it("leaves services Clowder didn't deploy alone", async () => {
        owners.mockResolvedValueOnce(new Map());

        const { told } = await follow(
            [0, 1, 2, 3].map((count) => [container(count, "restarting")]),
        );

        expect(told).toEqual([]);
    });

    it("names a resource once, since its first loop", () => {
        const loop = (since: string) => ({ resourceId: "r", since, lastAt: since });

        expect([
            ...crashingResources({
                restarts: {},
                looping: { web: loop("2026-01-02"), db: loop("2026-01-01") },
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

    const sidecar = createServer((_request, response) => {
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
                                    State: { Status: "restarting" },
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
});
