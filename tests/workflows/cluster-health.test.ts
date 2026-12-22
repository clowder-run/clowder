import { createDb } from "@clowder/db";
import { clusters, notificationChannels } from "@clowder/db/schema/index";
import type { ClusterDiagnostics } from "@clowder/uncloud";
import { watchClusterHealth } from "@clowder/workflows/cluster-health";
import { SendClusterNotification } from "@clowder/workflows/jobs";
import { jobs } from "@clowder/workflows/schema";
import { eq, getTableName } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

const databaseName = `clowder_health_${randomUUID().replaceAll("-", "")}`;

const clusterId = randomUUID();

const channelId = randomUUID();

let admin: ReturnType<typeof createDb>;

let db: ReturnType<typeof createDb>;

/** What the cluster answers next, the last one again once they run out; null fails the request. */
let answers: (string[] | null)[] = [];

const sidecar = createServer((_request, response) => {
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

/** Runs one check and returns the notifications it queued. */
async function check(...next: (string[] | null)[]) {
    answers = next;
    const table = getTableName(jobs);

    await db.$client.query(`DELETE FROM "${table}"`);
    await watchClusterHealth(db, new AbortController().signal, 0);

    const { rows } = await db.$client.query<{ payload: object }>(
        `SELECT payload FROM "${table}" WHERE name = $1`,
        [SendClusterNotification.name],
    );

    return rows.map((row) => row.payload);
}

it("notifies once per change, and only the channels that asked", async () => {
    await expect(check([])).resolves.toEqual([]);
    await expect(check(["prod-2 is down"])).resolves.toEqual([
        expect.objectContaining({
            clusterId,
            channelId,
            problem: "degraded",
            issues: ["prod-2 is down"],
        }),
    ]);
    await expect(check(["prod-2 is down"])).resolves.toEqual([]);
    await expect(check(null)).resolves.toEqual([
        expect.objectContaining({ problem: "unreachable", issues: [] }),
    ]);
    await expect(check([])).resolves.toEqual([expect.objectContaining({ problem: null })]);
});

it("ignores a problem the second check doesn't find", async () => {
    await expect(check(null, [])).resolves.toEqual([]);

    const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));

    expect(cluster!.healthProblem).toBeNull();
});
