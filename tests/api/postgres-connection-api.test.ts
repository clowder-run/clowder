import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { clusters, deployments, projects, resources } from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { postgresService } from "../../packages/uncloud/src/compose-ports";
import type { Context } from "../../packages/api/src/context";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import {
    manifestPostgresEnv,
    postgresEnv,
} from "../../packages/api/src/routers/resources/postgres";
import type { Access } from "../../packages/api/src/scopes";
import { insertUserWithOrganization } from "../users";

const everything: Access = {
    grants: [{ permissions: null, targets: { scope: "all" } }],
    targets: { scope: "all" },
};

const draft = "# Database\nservices:\n  db:\n    image: postgres:18\n";

function published(port: number) {
    return `${draft}    x-ports: ['${port}:5432/tcp@host']\n`;
}

describe("external connection API", () => {
    const databaseName = `clowder_connections_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;
    let organizationId: string;
    let failSidecar = false;
    let sidecarRequests = 0;
    let publicIp = "203.0.113.10";

    const server = createServer((request, response) => {
        sidecarRequests++;
        response.setHeader("Content-Type", "application/json");

        if (failSidecar) {
            response.writeHead(503);
            response.end(JSON.stringify({ error: "offline" }));

            return;
        }

        if (request.url === "/api/v1/machines") {
            response.end(JSON.stringify({ items: [{ id: "machine", publicIp }] }));

            return;
        }

        response.end(
            JSON.stringify({
                items: [
                    {
                        id: "live",
                        name: "live",
                        mode: "replicated",
                        hookContainers: [],
                        containers: [
                            {
                                machineId: "machine",
                                machineName: "machine",
                                container: {
                                    Config: {
                                        Labels: { "uncloud.service.ports": "15435:5432/tcp@host" },
                                    },
                                },
                            },
                        ],
                    },
                ],
            }),
        );
    });

    beforeAll(async () => {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();

        if (!address || address instanceof String) throw new Error("Missing server address");
        // SAFETY: listen(0, '127.0.0.1') creates a TCP server, never a Unix socket.
        const port = (address as import("node:net").AddressInfo).port;
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });
        organizationId = await insertUserWithOrganization(
            db,
            "connections",
            "Connections",
            "connections@example.test",
        );
        // SAFETY: these procedures only read the session identity and organization.
        context = {
            db,
            session: {
                user: { id: "connections" },
                session: { activeOrganizationId: organizationId },
            },
        } as Context;
        await db.insert(clusters).values({
            id: clusterId,
            name: "Cluster",
            sidecarUrl: `http://127.0.0.1:${port}`,
            sidecarToken: "secret",
            organizationId,
        });
        await db.insert(projects).values({ id: projectId, name: "Project", clusterId });
    }, 30_000);

    beforeEach(async () => {
        vi.stubEnv("APP_SECRET", "postgres-connection-test-secret-at-least-32-bytes");
        failSidecar = false;
        sidecarRequests = 0;
        publicIp = "203.0.113.10";
        await db.delete(deployments);
        await db.delete(resources);
    });

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await db?.$client.end();

        if (admin) {
            await admin.$client.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
            await admin.$client.end();
        }
    });

    async function resource(draftSpec = draft, spec: string | null = null) {
        const resourceId = randomUUID();
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "Postgres",
            type: "database",
            settings: { engine: "postgresql" },
            draftSpec,
            spec,
        });

        return { clusterId, projectId, resourceId, expectedSpec: draftSpec, expectedSource: null };
    }

    it("avoids draft, deployed, queued and live ports, saves only the draft, and reports pending deployment", async () => {
        await resource(published(15432), published(15433));
        const input = await resource(draft, draft);
        const deploymentId = randomUUID();
        await db.insert(deployments).values({
            id: deploymentId,
            jobId: deploymentId,
            clusterId,
            resourceId: input.resourceId,
            name: "DeployResource",
            status: "queued",
            spec: published(15434),
        });
        const updated = await call(resourcesRouter.enableExternalConnection, input, { context });
        expect(updated.spec).toBe(draft);
        expect(updated.draftSpec).toContain("# Database");
        expect(postgresService(updated.draftSpec!)?.published?.port).toBe(15436);
        expect(await db.select().from(deployments)).toHaveLength(1);
        expect(await call(resourcesRouter.getConnection, input, { context })).toMatchObject({
            externalPort: 15436,
            pendingDeployment: true,
            external: "postgresql://postgres:@203.0.113.10:15436/postgres",
        });
        await db
            .update(resources)
            .set({ spec: updated.draftSpec })
            .where(eq(resources.id, input.resourceId));
        expect(await call(resourcesRouter.getConnection, input, { context })).toMatchObject({
            pendingDeployment: false,
        });

        const again = await call(
            resourcesRouter.enableExternalConnection,
            { ...input, expectedSpec: updated.draftSpec },
            { context },
        );

        expect(again.draftSpec).toBe(updated.draftSpec);
    });

    it("resolves built-in identity variables in the connection URL like a deploy", async () => {
        const input = await resource();
        await db
            .update(resources)
            .set({
                settings: {
                    engine: "postgresql",
                    env: "POSTGRES_PASSWORD=${CLOWDER_RESOURCE_ID}\nPOSTGRES_DB=${CLOWDER_PROJECT_NAME}\n",
                },
            })
            .where(eq(resources.id, input.resourceId));

        expect(await call(resourcesRouter.getConnection, input, { context })).toMatchObject({
            internal: expect.stringContaining(`:${input.resourceId}@`),
        });
        expect((await call(resourcesRouter.getConnection, input, { context }))?.internal).toMatch(
            /\/Project$/u,
        );
    });

    it("uses the password Compose environment sets from a Variable", async () => {
        const input = await resource(
            `${draft}    environment:\n      POSTGRES_PASSWORD: \${DB_PASSWORD}\n`,
        );

        await db
            .update(resources)
            .set({ settings: { engine: "postgresql", env: "DB_PASSWORD=secret\n" } })
            .where(eq(resources.id, input.resourceId));

        expect((await call(resourcesRouter.getConnection, input, { context }))?.internal).toContain(
            "postgres:secret@",
        );
    });

    it("refuses to show credentials whose reference can't resolve, but still execs", async () => {
        const input = await resource();

        await db
            .update(resources)
            .set({
                settings: {
                    engine: "postgresql",
                    env: `POSTGRES_PASSWORD={{ ${randomUUID()}.PASSWORD }}\n`,
                },
            })
            .where(eq(resources.id, input.resourceId));

        await expect(call(resourcesRouter.getConnection, input, { context })).rejects.toMatchObject(
            {
                code: "PRECONDITION_FAILED",
                message: expect.stringContaining("The database's credentials can't be resolved:"),
            },
        );

        // Tables only needs the user to try, so it keeps working with the raw password.
        const [database] = await db
            .select()
            .from(resources)
            .where(eq(resources.id, input.resourceId));

        expect(await postgresEnv(db, clusterId, database!, draft, "db", everything)).toMatchObject({
            POSTGRES_PASSWORD: expect.stringContaining("{{"),
        });
    });

    it("refuses credentials Compose environment interpolates from a broken reference", async () => {
        const input = await resource(
            `${draft}    environment:\n      POSTGRES_PASSWORD: \${DB_PASSWORD}\n`,
        );

        await db
            .update(resources)
            .set({
                settings: {
                    engine: "postgresql",
                    env: `DB_PASSWORD={{ ${randomUUID()}.PASSWORD }}\n`,
                },
            })
            .where(eq(resources.id, input.resourceId));

        await expect(call(resourcesRouter.getConnection, input, { context })).rejects.toMatchObject(
            {
                code: "PRECONDITION_FAILED",
                message: expect.stringContaining("does not exist on this cluster"),
            },
        );

        // A Variable that can't interpolate leaves no credentials either.
        await db
            .update(resources)
            .set({
                settings: {
                    engine: "postgresql",
                    env: `DB_PASSWORD=\${MISSING:?}\nOTHER={{ ${randomUUID()}.KEY }}\n`,
                },
            })
            .where(eq(resources.id, input.resourceId));

        await expect(call(resourcesRouter.getConnection, input, { context })).rejects.toMatchObject(
            {
                code: "PRECONDITION_FAILED",
                message: expect.stringContaining("The database's credentials can't be resolved:"),
            },
        );

        // A broken reference elsewhere still shows the credentials, interpolated like a deploy.
        await db
            .update(resources)
            .set({
                settings: {
                    engine: "postgresql",
                    env: `DB_PASSWORD=secret\nOTHER={{ ${randomUUID()}.KEY }}\n`,
                },
            })
            .where(eq(resources.id, input.resourceId));

        expect((await call(resourcesRouter.getConnection, input, { context }))?.internal).toContain(
            "postgres:secret@",
        );
    });

    it("puts an IPv6 machine address in brackets", async () => {
        publicIp = "2001:db8::10";
        const input = await resource(published(15432), published(15432));
        const external = (await call(resourcesRouter.getConnection, input, { context }))?.external;

        expect(external).toBe("postgresql://postgres:@[2001:db8::10]:15432/postgres");
        expect(new URL(external!).port).toBe("15432");
    });

    it("resolves a manifests database's credentials from the spec it is given", async () => {
        const secretsId = randomUUID();

        await db.insert(resources).values({
            id: secretsId,
            projectId,
            environmentId: projectId,
            name: "Secrets",
            type: "database",
            settings: { engine: "postgresql", env: "PASSWORD=s3cret\n" },
            draftSpec: draft,
        });

        const statefulSet = (password: string) => `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: postgres
spec:
  selector:
    matchLabels:
      app: postgres
  template:
    metadata:
      labels:
        app: postgres
    spec:
      containers:
        - name: postgres
          image: postgres:18
          env:
            - name: POSTGRES_PASSWORD
              value: "${password}"
`;

        // Only the draft references Secrets; the deployed spec has a literal password.
        const draftSpec = statefulSet(`{{ ${secretsId}.PASSWORD }}`);

        const [database] = await db
            .insert(resources)
            .values({
                id: randomUUID(),
                projectId,
                environmentId: projectId,
                name: "Postgres",
                type: "manifests",
                settings: { engine: "postgresql" },
                draftSpec,
                spec: statefulSet("old"),
            })
            .returning();

        expect(
            await manifestPostgresEnv(db, clusterId, database!, draftSpec, everything),
        ).toMatchObject({
            POSTGRES_PASSWORD: "s3cret",
        });

        // A reference that can't resolve never comes back as the password.
        await expect(
            manifestPostgresEnv(
                db,
                clusterId,
                database!,
                statefulSet(`{{ ${randomUUID()}.PASSWORD }}`),
                everything,
            ),
        ).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: expect.stringContaining("does not exist on this cluster"),
        });
    });

    it("only warns about an external port that has not been deployed", async () => {
        const internalOnly = await resource();
        expect(await call(resourcesRouter.getConnection, internalOnly, { context })).toMatchObject({
            externalPort: null,
            pendingDeployment: false,
        });

        const unrelatedEdit = await resource(
            `${published(15432)}# unrelated edit\n`,
            published(15432),
        );

        expect(await call(resourcesRouter.getConnection, unrelatedEdit, { context })).toMatchObject(
            { externalPort: 15432, pendingDeployment: false },
        );
        const changedPort = await resource(published(15433), published(15432));
        expect(await call(resourcesRouter.getConnection, changedPort, { context })).toMatchObject({
            pendingDeployment: true,
        });
    });

    it("leaves out an address that is also a hidden value", async () => {
        const input = await resource(
            'services:\n  postgres:\n    image: postgres\n    environment: { ADDRESS: &a "198.51.100.7:15432:5432/tcp@host" }\n    x-ports: [*a]\n',
        );

        const connection = (resources: ("read" | "secrets")[]) =>
            call(resourcesRouter.getConnection, input, {
                context: {
                    db,
                    session: null,
                    apiKey: { id: "key", name: null, organizationId, permissions: { resources } },
                },
            });

        expect(await connection(["read", "secrets"])).toMatchObject({
            external: expect.stringContaining("198.51.100.7"),
        });
        expect(await connection(["read"])).toMatchObject({ enabled: true, external: null });
    });

    it("allocates different ports for simultaneous requests in the same cluster", async () => {
        const first = await resource();
        const second = await resource();

        const results = await Promise.all([
            call(resourcesRouter.enableExternalConnection, first, { context }),
            call(resourcesRouter.enableExternalConnection, second, { context }),
        ]);

        expect(
            new Set(results.map((row) => postgresService(row.draftSpec!)?.published?.port)).size,
        ).toBe(2);
    });

    it("rejects stale drafts without changing the saved text", async () => {
        const input = await resource();
        await expect(
            call(
                resourcesRouter.enableExternalConnection,
                { ...input, expectedSpec: "old" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(sidecarRequests).toBe(0);
        const [saved] = await db.select().from(resources).where(eq(resources.id, input.resourceId));
        expect(saved!.draftSpec).toBe(draft);
    });

    it("does not choose a port if the sidecar is unavailable", async () => {
        const input = await resource();
        failSidecar = true;
        await expect(
            call(resourcesRouter.enableExternalConnection, input, { context }),
        ).rejects.toThrow();
        const [saved] = await db.select().from(resources).where(eq(resources.id, input.resourceId));
        expect(saved!.draftSpec).toBe(draft);
    });

    it("rejects mismatched clusters, managed resources and non-PostgreSQL resources", async () => {
        const input = await resource();
        const otherCluster = randomUUID();
        await db.insert(clusters).values({
            id: otherCluster,
            name: "Other",
            organizationId,
            sidecarUrl: "http://unreachable.test",
            sidecarToken: "secret",
        });
        await expect(
            call(
                resourcesRouter.enableExternalConnection,
                { ...input, clusterId: otherCluster },
                { context },
            ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        // Only the monitoring resource is locked; Caddy, also internal, is editable.
        await db.$client.query(
            `INSERT INTO cluster_monitoring (cluster_id, project_id, resource_id, encrypted_password)
             SELECT cluster_id, id, $2, 'unused' FROM projects WHERE id = $1`,
            [input.projectId, input.resourceId],
        );
        await expect(
            call(resourcesRouter.enableExternalConnection, input, { context }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await db.$client.query("DELETE FROM cluster_monitoring WHERE resource_id = $1", [
            input.resourceId,
        ]);
        await db
            .update(resources)
            .set({ settings: { engine: "mongodb" } })
            .where(eq(resources.id, input.resourceId));
        await expect(
            call(resourcesRouter.enableExternalConnection, input, { context }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await call(resourcesRouter.getConnection, input, { context })).toBeNull();
        expect(sidecarRequests).toBe(0);
    });

    it("refuses a Variables save over Variables that changed since the edit began", async () => {
        const { projectId, resourceId } = await resource();
        const input = { projectId, resourceId };

        await call(resourcesRouter.updateVariables, { ...input, env: "A=1\n" }, { context });

        await expect(
            call(
                resourcesRouter.updateVariables,
                { ...input, env: "B=2\n", expectedEnv: "" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        const saved = await call(
            resourcesRouter.updateVariables,
            { ...input, env: "A=1\nB=2\n", expectedEnv: "A=1\n" },
            { context },
        );

        // SAFETY: updateVariables always stores Variables as a string in `settings.env`.
        expect((saved.settings as { env: string }).env).toBe("A=1\nB=2\n");
    });

    it("edits database resources like Compose resources and keeps their engine", async () => {
        const { projectId, resourceId } = await resource();

        await call(
            resourcesRouter.updateVariables,
            { projectId, resourceId, env: "POSTGRES_DB=app\n" },
            { context },
        );
        await call(
            resourcesRouter.updateSettings,
            { projectId, resourceId, prefixNames: false },
            { context },
        );

        const updated = await call(
            resourcesRouter.updateDetails,
            { projectId, resourceId, name: "Main database" },
            { context },
        );

        expect(updated).toMatchObject({
            name: "Main database",
            type: "database",
            settings: { engine: "postgresql", env: "POSTGRES_DB=app\n", prefixNames: false },
        });
    });
});
