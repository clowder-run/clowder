import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createDb } from "@clowder/db";
import { deleteExpiredDeployments } from "@clowder/db/deployments";
import {
    clusters,
    deploymentLogs,
    deployments,
    type DeploymentStatus,
    environments,
    organization,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { runHealthCheck } from "../../packages/workflows/src/health-check";
import { dropTestDatabase } from "../database";

describe("deployment retention (PostgreSQL)", () => {
    const databaseName = `clowder_retention_test_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    const previewId = randomUUID();
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        await db
            .insert(organization)
            .values({ id: "org", name: "org", slug: "org", createdAt: new Date() });
        await db.insert(clusters).values({ id: clusterId, name: "c", organizationId: "org" });
        await db.insert(projects).values({ id: projectId, name: "p", clusterId });
        await db.insert(environments).values({
            id: previewId,
            projectId,
            name: "pr-1",
            pullRequest: {
                connectionId: "c",
                repositoryUrl: "https://example.test/r",
                number: "1",
            },
        });
    }, 30_000);

    beforeEach(async () => {
        await db.delete(resources);
        await db.delete(deployments);
    });

    afterAll(async () => {
        await db.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin.$client.end();
    });

    async function resource(environmentId = projectId) {
        const id = randomUUID();
        await db.insert(resources).values({ id, name: id, projectId, environmentId });

        return id;
    }

    /** A deployment created and finished `age` days ago, with a log line and saved inputs. */
    async function seed(
        resourceId: string | null,
        status: DeploymentStatus,
        age: number,
        extra: Partial<typeof deployments.$inferInsert> = {},
        text = "line",
    ) {
        const id = randomUUID();
        const at = new Date(Date.now() - age * 86_400_000);

        await db.insert(deployments).values({
            id,
            clusterId,
            resourceId,
            name: "DeployResource",
            status,
            jobId: id,
            createdAt: at,
            finishedAt: status === "queued" || status === "running" ? null : at,
            ...extra,
        });
        await db.insert(deploymentLogs).values({ deploymentId: id, text });
        await db.insert(resourceDeploymentInputs).values({ deploymentId: id, prefix: "x" });

        return id;
    }

    const remaining = async () =>
        (await db.select({ id: deployments.id }).from(deployments)).map((row) => row.id).toSorted();

    it("deletes only old rows nothing reads, with their logs and inputs", async () => {
        const app = await resource();
        const recent = await resource();
        const built = await resource();
        const idle = await resource();
        const preview = await resource(previewId);
        const day = (age: number) => new Date(Date.now() - age * 86_400_000);

        const gone = [
            await seed(app, "ready", 400),
            await seed(app, "failed", 300),
            await seed(app, "cancelled", 300),
            // A build past the three whose images are kept.
            await seed(built, "ready", 500, { buildSpec: "services: {}" }),
        ];

        const kept = [
            // Live: the ready one that finished last, though another was created after it.
            await seed(app, "ready", 200, { finishedAt: day(100) }),
            // Newest ready by creation, which some readers take instead.
            await seed(app, "ready", 150, { finishedAt: day(140) }),
            // A ready one with no finish time, which `finished_at desc` puts first.
            await seed(app, "ready", 350, { finishedAt: null }),
            // Newest of its status, and attempts that reached the cluster.
            await seed(app, "failed", 120),
            await seed(app, "failed", 310, { progress: 5 }),
            await seed(app, "cancelled", 120),
            await seed(app, "cancelled", 310, { progress: 5 }),
            // Reached the cluster before progress was recorded; the log viewer reads its services.
            await seed(app, "failed", 320, {}, "Deploying Compose to the cluster."),
            // Within the retention, though newer ones replaced it.
            await seed(recent, "ready", 89),
            await seed(recent, "ready", 10),
            await seed(app, "queued", 400),
            await seed(app, "running", 400),
            await seed(app, "ready", 400, { name: "ProvisionSandbox" }),
            await seed(null, "ready", 400, { name: "InitializeCluster" }),
            // The three builds image pruning keeps, and the newest failed one.
            await seed(built, "ready", 400, { buildSpec: "services: {}" }),
            await seed(built, "ready", 300, { buildSpec: "services: {}" }),
            await seed(built, "ready", 200, { buildSpec: "services: {}" }),
            await seed(built, "failed", 400, { buildSpec: "services: {}" }),
            await seed(built, "ready", 100),
            // A live deployment survives however old.
            await seed(idle, "ready", 2000),
            await seed(preview, "ready", 400),
            await seed(preview, "ready", 300),
        ];

        await runHealthCheck(db, AbortSignal.timeout(30_000));

        expect(gone).not.toHaveLength(0);
        expect(await remaining()).toEqual(kept.toSorted());

        for (const table of [deploymentLogs, resourceDeploymentInputs]) {
            const rows = await db.select({ id: table.deploymentId }).from(table);
            expect(rows.map((row) => row.id).toSorted()).toEqual(kept.toSorted());
        }
    });

    it("deletes a bounded batch, oldest first", async () => {
        const app = await resource();
        await seed(app, "ready", 400);
        const newer = await seed(app, "ready", 300);
        const live = await seed(app, "ready", 200);

        await deleteExpiredDeployments(db, 1);

        expect(await remaining()).toEqual([newer, live].toSorted());
    });
});
