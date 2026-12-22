import { createDb } from "@clowder/db";
import { clusters, deployments, notificationChannels } from "@clowder/db/schema/index";
import type { ClusterDiagnostics } from "@clowder/uncloud";
import { watchClusterHealth } from "@clowder/workflows/cluster-health";
import { type ClusterNotification, SendClusterNotification } from "@clowder/workflows/jobs";
import { deliverClusterNotification } from "@clowder/workflows/notifications/send";
import { jobs } from "@clowder/workflows/schema";
import { eq, getTableName } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

const databaseName = `clowder_health_${randomUUID().replaceAll("-", "")}`;

const clusterId = randomUUID();

const channelId = randomUUID();

let admin: ReturnType<typeof createDb>;

let db: ReturnType<typeof createDb>;

/** What the cluster answers next, the last one again once they run out; null fails the request. */
let answers: (string[] | null)[] = [];

let requests = 0;

const sidecar = createServer((_request, response) => {
    requests++;
    const issues = answers.length > 1 ? answers.shift()! : answers[0]!;

    if (!issues) {
        response.writeHead(503).end();

        return;
    }

    const diagnostics: ClusterDiagnostics = {
        status: issues.length ? "degraded" : "healthy",
        issues,
        machines: [],
        links: [],
        versionDrift: false,
    };

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(diagnostics));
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
    vi.stubEnv("APP_SECRET", "cluster-health-test-secret-at-least-32-bytes");

    sidecar.listen(0, "127.0.0.1");
    await once(sidecar, "listening");
    // SAFETY: a server listening on a TCP port has an AddressInfo address.
    const { port } = sidecar.address() as AddressInfo;

    const organizationId = await insertUserWithOrganization(
        db,
        "health-owner",
        "Owner",
        "health@example.test",
    );

    await db.insert(clusters).values({
        id: clusterId,
        name: "prod",
        organizationId,
        sidecarUrl: `http://127.0.0.1:${port}`,
        sidecarToken: "token",
    });

    const channel = {
        organizationId,
        type: "webhook" as const,
        config: JSON.stringify({ type: "webhook", url: "https://example.test" }),
    };

    await db.insert(notificationChannels).values([
        {
            ...channel,
            id: channelId,
            name: "Clusters",
            events: ["cluster.unhealthy", "cluster.recovered"],
        },
        { ...channel, id: randomUUID(), name: "Deploys", events: ["deployment.failed"] },
        {
            ...channel,
            id: randomUUID(),
            name: "Paused",
            events: ["cluster.unhealthy"],
            enabled: false,
        },
    ]);
}, 60_000);

afterAll(async () => {
    sidecar.close();
    await globalThis.__clowderJobStoreDispose?.();
    await db?.$client.end();
    await dropTestDatabase(admin, databaseName);
    await admin.$client.end();
    vi.unstubAllEnvs();
});

type Answers = (string[] | null)[];

/** Checks at once, as many times as asked, and returns the notifications that queued. */
async function check(next: Answers, times = 1) {
    answers = next;
    const table = getTableName(jobs);

    await db.$client.query(`DELETE FROM "${table}"`);
    await Promise.all(
        Array.from({ length: times }, () =>
            watchClusterHealth(db, new AbortController().signal, 50),
        ),
    );

    const { rows } = await db.$client.query<{ payload: ClusterNotification }>(
        `SELECT payload FROM "${table}" WHERE name = $1`,
        [SendClusterNotification.name],
    );

    return rows.map((row) => row.payload);
}

async function storedHealth() {
    const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));

    return cluster!.health;
}

beforeEach(async () => {
    requests = 0;
    await db.update(clusters).set({ health: null });
});

it("notifies once per change, and only the channels that asked", async () => {
    await expect(check([[]])).resolves.toEqual([]);
    await expect(check([["prod-2 is down"]])).resolves.toEqual([
        expect.objectContaining({
            clusterId,
            channelId,
            problem: "degraded",
            issues: ["prod-2 is down"],
        }),
    ]);
    await expect(check([["prod-2 is down"]])).resolves.toEqual([]);
    await expect(check([null])).resolves.toEqual([
        expect.objectContaining({ problem: "unreachable", issues: [] }),
    ]);
    await expect(check([[]])).resolves.toEqual([expect.objectContaining({ problem: null })]);
});

it("notifies about a new issue on a cluster that already has one", async () => {
    const drift = "machine daemon or Docker versions differ";

    await check([[drift]]);
    await expect(check([[drift, "prod-2 is down"]])).resolves.toEqual([
        expect.objectContaining({ issues: [drift, "prod-2 is down"] }),
    ]);

    const { at } = (await storedHealth())!;

    // One of them going away is no news, but coming back is.
    await expect(check([[drift]])).resolves.toEqual([]);
    await expect(storedHealth()).resolves.toEqual({ problem: "degraded", issues: [drift], at });
    await expect(check([[drift, "prod-2 is down"]])).resolves.toHaveLength(1);
});

it("tells issues apart without their error text", async () => {
    await check([["prod-2 did not respond: dial tcp 10.0.0.2:51000"]]);
    await expect(check([["prod-2 did not respond: context canceled"]])).resolves.toEqual([]);
});

it("ignores what the second check doesn't confirm", async () => {
    await expect(check([null, []])).resolves.toEqual([]);
    await expect(check([["prod-2 is down"], null])).resolves.toEqual([]);
    await expect(check([["prod-2 is behind"], ["prod-3 is behind"]])).resolves.toEqual([]);
    await expect(storedHealth()).resolves.toBeNull();
});

it("keeps a known issue that only one of the checks missed", async () => {
    const both = ["prod-2 is down", "prod-3 is down"];

    await check([both]);
    await expect(check([["prod-2 is down"], both])).resolves.toEqual([]);
    await expect(storedHealth()).resolves.toMatchObject({ issues: both });
    await expect(check([both])).resolves.toEqual([]);
});

it("sends one notification when two workers check at once", async () => {
    await expect(check([null], 2)).resolves.toHaveLength(1);
});

it("still checks the others when one cluster's token can't be decrypted", async () => {
    const broken = randomUUID();

    await db.$client.query(
        `INSERT INTO clusters (id, name, organization_id, sidecar_url, sidecar_token, created_at, updated_at)
         SELECT $1, 'broken', organization_id, sidecar_url, 'enc:v1:broken', now(), now() FROM clusters WHERE id = $2`,
        [broken, clusterId],
    );

    await expect(check([null])).resolves.toEqual([expect.objectContaining({ clusterId })]);
    await db.delete(clusters).where(eq(clusters.id, broken));
});

it("leaves a cluster alone while a machine is added to it", async () => {
    const id = randomUUID();

    await db
        .insert(deployments)
        .values({ id, clusterId, name: "AddMachine", status: "running", jobId: id });
    await expect(check([["prod-3 is down"]])).resolves.toEqual([]);

    await db.update(deployments).set({ status: "failed" }).where(eq(deployments.id, id));
    await expect(check([["prod-3 is down"]])).resolves.toHaveLength(1);
});

it("notices a machine being added between the two checks", async () => {
    const id = randomUUID();

    answers = [["prod-3 is down"]];
    const watching = watchClusterHealth(db, new AbortController().signal, 1000);

    await vi.waitFor(() => expect(requests).toBe(1));
    await db
        .insert(deployments)
        .values({ id, clusterId, name: "AddMachine", status: "queued", jobId: id });
    await watching;

    await expect(storedHealth()).resolves.toBeNull();
    await db.delete(deployments).where(eq(deployments.id, id));
});

it("drops a late delivery once the cluster's health changed again", async () => {
    // The channel's address is refused, so only a delivery that is sent fails.
    await db
        .update(notificationChannels)
        .set({ config: JSON.stringify({ type: "webhook", url: "http://127.0.0.1:1" }) })
        .where(eq(notificationChannels.id, channelId));

    const { signal } = new AbortController();
    const [down] = await check([null]);

    await expect(deliverClusterNotification(db, down!, signal)).rejects.toThrow("won't call");
    await check([[]]);
    await expect(deliverClusterNotification(db, down!, signal)).resolves.toBeUndefined();
});
