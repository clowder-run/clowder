import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createRouterClient } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    clusters,
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { encryptLegacyVariables } from "@clowder/db/legacy-variables";
import { encryptVariables } from "@clowder/db/secret-column";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { accessFor } from "../../packages/api/src/scopes";
import { hideResourceValues } from "../../packages/api/src/secrets";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

describe("Variables encrypted at rest (PostgreSQL)", () => {
    const databaseName = `clowder_variables_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    const resourceId = randomUUID();
    const client = createRouterClient(resourcesRouter, { context: () => context });

    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;

    // What a database dump would show.
    async function storedEnv() {
        const { rows } = await db.$client.query<{ env: string }>(
            "SELECT settings->>'env' AS env FROM resources WHERE id = $1",
            [resourceId],
        );

        return rows[0]?.env;
    }

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const organizationId = await insertUserWithOrganization(
            db,
            "owner",
            "Owner",
            "owner@example.test",
        );

        // SAFETY: these procedures read only identity and active organization from the session.
        context = {
            db,
            session: { user: { id: "owner" }, session: { activeOrganizationId: organizationId } },
        } as Context;
        await db.insert(clusters).values({
            id: clusterId,
            name: "Cluster",
            organizationId,
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "token",
        });
        await db.insert(projects).values({ id: projectId, clusterId, name: "Shop" });
        // Saved before encryption: plain text, read back as it is.
        await db.$client.query(
            `INSERT INTO resources (id, project_id, environment_id, name, slug, spec, settings, created_at, updated_at)
             VALUES ($1, $2, $2, 'web', 'web-k3f9x2', 'services: {}', '{"env": "LEGACY=1\\n", "prefixNames": true}', now(), now())`,
            [resourceId, projectId],
        );
    });

    beforeEach(() => {
        vi.stubEnv("APP_SECRET", "a".repeat(64));
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await db.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin.$client.end();
    });

    it("reads Variables saved before encryption", async () => {
        const resource = await client.getResource({ projectId, resourceId });

        expect(resource.settings).toMatchObject({ env: "LEGACY=1\n", prefixNames: true });
    });

    it("stores saved Variables encrypted and returns them in plain text", async () => {
        const saved = await client.updateVariables({
            projectId,
            resourceId,
            env: "DB_PASSWORD=hunter2\n",
            expectedEnv: "LEGACY=1\n",
        });

        expect(saved.settings).toMatchObject({ env: "DB_PASSWORD=hunter2\n", prefixNames: true });
        expect(await storedEnv()).toMatch(/^enc:v1:/u);
        expect(await storedEnv()).not.toContain("hunter2");
        expect((await client.getResource({ projectId, resourceId })).settings).toMatchObject({
            env: "DB_PASSWORD=hunter2\n",
        });
    });

    it("encrypts Variables that look encrypted already", async () => {
        const env = "enc:v1:not-really\n";

        await client.updateVariables({ projectId, resourceId, env });

        expect(await storedEnv()).not.toBe(env);
        expect((await client.getResource({ projectId, resourceId })).settings).toMatchObject({
            env,
        });
        await client.updateVariables({ projectId, resourceId, env: "DB_PASSWORD=hunter2\n" });
    });

    it("still refuses a save over Variables that changed meanwhile", async () => {
        await expect(
            client.updateVariables({
                projectId,
                resourceId,
                env: "X=1\n",
                expectedEnv: "STALE=1\n",
            }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect((await client.getResource({ projectId, resourceId })).settings).toMatchObject({
            env: "DB_PASSWORD=hunter2\n",
        });
    });

    it("encrypts each deployment's copy of the Variables", async () => {
        const deploymentId = randomUUID();

        await db.insert(deployments).values({
            id: deploymentId,
            clusterId,
            resourceId,
            name: "DeployResource",
            jobId: deploymentId,
            status: "ready",
        });
        await db
            .insert(resourceDeploymentInputs)
            .values({ deploymentId, prefix: "web-k3f9x2", env: "DB_PASSWORD=hunter2\n" });

        const { rows } = await db.$client.query<{ env: string }>(
            "SELECT encrypted_env AS env FROM resource_deployment_inputs WHERE deployment_id = $1",
            [deploymentId],
        );

        expect(rows[0]?.env).toMatch(/^enc:v1:/u);

        const [copy] = await db
            .select({ env: resourceDeploymentInputs.env })
            .from(resourceDeploymentInputs)
            .where(eq(resourceDeploymentInputs.deploymentId, deploymentId));

        expect(copy?.env).toBe("DB_PASSWORD=hunter2\n");

        // The deployed copy decrypts through the graph's subqueries, so nothing shows as undeployed.
        const graph = await client.getProjectGraph({ projectId });

        expect(graph.resources.find(({ id }) => id === resourceId)?.changed).toBe(false);
        expect((await client.getPendingChanges({ projectId, resourceId })).env).toEqual({
            live: "DB_PASSWORD=hunter2\n",
            next: "DB_PASSWORD=hunter2\n",
        });
    });

    it("keeps other settings writable without touching the Variables", async () => {
        await db
            .update(resources)
            .set({ settings: { env: "A=1\n", prefixNames: false } })
            .where(eq(resources.id, resourceId));

        expect(await storedEnv()).toMatch(/^enc:v1:/u);
        expect((await client.getResource({ projectId, resourceId })).settings).toEqual({
            env: "A=1\n",
            prefixNames: false,
        });
    });

    it("reads settings without a string env as they are", async () => {
        const id = randomUUID();

        await db.$client.query(
            `INSERT INTO resources (id, project_id, environment_id, name, slug, spec, settings, created_at, updated_at)
             VALUES ($1, $2, $2, 'odd', 'odd-p2m8q4', 'services: {}', '{"env": null, "prefixNames": true}', now(), now())`,
            [id, projectId],
        );

        expect((await client.getResource({ projectId, resourceId: id })).settings).toEqual({
            env: null,
            prefixNames: true,
        });
    });

    it("refuses text added to encrypted Variables", async () => {
        await client.updateVariables({ projectId, resourceId, env: "A=1\n" });

        const before = await storedEnv();

        const write = (env: string) =>
            db.$client.query(
                "UPDATE resources SET settings = settings || jsonb_build_object('env', $2::text) WHERE id = $1",
                [resourceId, env],
            );

        await expect(write(`${before}\nB=2\n`)).rejects.toThrow("resources_variables_intact");

        expect(await storedEnv()).toBe(before);

        await expect(write(`B=2\n${before}\n`)).rejects.toThrow("resources_variables_intact");

        // A plain value that only mentions the marker isn't encrypted text.
        await write("TOKEN=enc:v1:legacy\n");

        // Clearing them stores an encrypted empty text, which passes too.
        await client.updateVariables({ projectId, resourceId, env: "" });
        expect((await client.getResource({ projectId, resourceId })).settings).toMatchObject({
            env: "",
        });
    });

    describe("Variables that can't be decrypted", () => {
        const spec = "services:\n  web:\n    image: nginx\n";
        let id: string;
        let deploymentId: string;

        // A valid envelope sealed under a key this install doesn't have.
        const foreign = () => {
            vi.stubEnv("APP_SECRET", "b".repeat(64));
            const sealed = encryptVariables("PASS=lost\n");
            vi.stubEnv("APP_SECRET", "a".repeat(64));

            return sealed;
        };

        const storedIn = async (resource: string) => {
            const { rows } = await db.$client.query<{ env: string }>(
                "SELECT settings->>'env' AS env FROM resources WHERE id = $1",
                [resource],
            );

            return rows[0]?.env;
        };

        let sealed: string;

        beforeEach(async () => {
            id = randomUUID();
            deploymentId = randomUUID();
            sealed = foreign();
            await db.insert(resources).values({
                id,
                projectId,
                environmentId: projectId,
                name: "broken",
                slug: `broken-${id}`,
                spec,
                draftSpec: spec,
            });
            await db.insert(deployments).values({
                id: deploymentId,
                clusterId,
                resourceId: id,
                name: "DeployResource",
                jobId: deploymentId,
                status: "ready",
                spec,
            });
            await db.$client.query(
                "UPDATE resources SET settings = jsonb_build_object('env', $2::text) WHERE id = $1",
                [id, sealed],
            );
            await db.$client.query(
                "INSERT INTO resource_deployment_inputs (deployment_id, prefix, encrypted_env) VALUES ($1, $3, $2)",
                [deploymentId, sealed, `broken-${id}`],
            );
        });

        afterEach(async () => {
            await db.delete(resources).where(eq(resources.id, id));
        });

        it("still draws the canvas and lists the resource", async () => {
            const graph = await client.getProjectGraph({ projectId });

            expect(graph.resources.map((resource) => resource.id)).toEqual(
                expect.arrayContaining([id, resourceId]),
            );
            // It deployed with the same unreadable Variables, so Apply must not pick it up.
            expect(graph.resources.find((resource) => resource.id === id)?.changed).toBe(false);
            expect((await client.getResource({ projectId, resourceId: id })).settings).toEqual({
                env: { unreadable: sealed },
            });
        });

        it("never deploys them as empty", async () => {
            await expect(client.deploy({ projectId, resourceId: id })).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: expect.stringContaining("can't be decrypted"),
            });
        });

        it("says why an edit that needs them is refused", async () => {
            await expect(
                client.updateComposeSpec({
                    projectId,
                    resourceId: id,
                    spec: `${spec}    init: true\n`,
                    expectedSpec: spec,
                    expectedSource: null,
                }),
            ).rejects.toMatchObject({
                code: "CONFLICT",
                message: expect.stringContaining("can't be decrypted"),
            });
            await expect(
                client.discardChanges({ projectId, resourceIds: [id] }),
            ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
            expect(await storedIn(id)).toBe(sealed);
        });

        it("keeps the stored text when other settings are written", async () => {
            const [row] = await db.select().from(resources).where(eq(resources.id, id));

            await db
                .update(resources)
                .set({ settings: { ...row!.settings, prefixNames: false } })
                .where(eq(resources.id, id));

            expect(await storedIn(id)).toBe(sealed);
        });

        it("lets them be replaced", async () => {
            const saved = await client.updateVariables({
                projectId,
                resourceId: id,
                env: "PASS=new\n",
                expectedEnv: "",
            });

            expect(saved.settings).toEqual({ env: "PASS=new\n" });

            // Cleared ones still differ from a deployed copy nobody can read, so Apply offers them.
            await client.updateVariables({ projectId, resourceId: id, env: "" });

            const graph = await client.getProjectGraph({ projectId });

            expect(graph.resources.find((resource) => resource.id === id)?.changed).toBe(true);
        });

        it("refuses to delete or move what it might use, until it is gone", async () => {
            const other = randomUUID();

            await db.insert(resources).values({
                id: other,
                projectId,
                environmentId: projectId,
                name: "other",
                draftSpec: spec,
            });

            const refused = {
                code: "CONFLICT",
                message: expect.stringContaining("\"broken\"'s Variables can't be decrypted"),
            };

            await expect(
                client.deleteResource({ projectId, resourceIds: [other] }),
            ).rejects.toMatchObject(refused);
            await expect(
                client.moveService({
                    projectId,
                    fromResourceId: other,
                    service: "web",
                    removeEmptySource: true,
                }),
            ).rejects.toMatchObject(refused);

            // Nobody can open an internal project to repair it, and it references nothing of theirs.
            const internalId = randomUUID();

            await db
                .insert(projects)
                .values({ id: internalId, clusterId, name: "Internal", isInternal: true });
            await db
                .update(resources)
                .set({ projectId: internalId, environmentId: internalId })
                .where(eq(resources.id, id));
            await expect(
                client.moveService({
                    projectId,
                    fromResourceId: other,
                    service: "web",
                    removeEmptySource: true,
                }),
            ).resolves.toMatchObject({ removedResourceId: other });
            await db
                .update(resources)
                .set({ projectId, environmentId: projectId })
                .where(eq(resources.id, id));

            // Its services are removed through the sidecar, which this test doesn't run.
            await db.update(resources).set({ spec: null }).where(eq(resources.id, id));
            await db.delete(deployments).where(eq(deployments.id, deploymentId));
            await expect(client.deleteResource({ projectId, resourceIds: [id] })).resolves.toEqual({
                ids: [id],
            });
        });

        it("shows someone who can't see values only that they're unreadable", async () => {
            const row = await client.getResource({ projectId, resourceId: id });

            const access = accessFor(
                [{ permissions: { resources: ["read"] }, targets: { scope: "all" } }],
                null,
            );

            expect(hideResourceValues(access, row).settings).toEqual({
                env: { unreadable: "(hidden)" },
            });
        });
    });

    it("counts an edit only when the Variables changed", async () => {
        const id = randomUUID();
        await db.insert(resources).values({
            id,
            projectId,
            environmentId: projectId,
            name: "counted",
            draftSpec: "services: {}",
            settings: { env: "A=1\n" },
        });

        const revision = async () =>
            (await client.getResource({ projectId, resourceId: id })).envRevision;

        await client.updateVariables({ projectId, resourceId: id, env: "A=1\n" });
        await client.updateComposeSpec({
            projectId,
            resourceId: id,
            spec: "services:\n  web:\n    image: nginx\n",
            expectedSpec: "services: {}",
            expectedSource: null,
        });
        expect(await revision()).toBe(0);

        await client.updateVariables({ projectId, resourceId: id, env: "A=2\n" });
        expect(await revision()).toBe(1);
    });

    describe("encryptLegacyVariables", () => {
        async function legacy(env: string) {
            const id = randomUUID();
            const deploymentId = randomUUID();

            await db.$client.query(
                `INSERT INTO resources (id, project_id, environment_id, name, slug, spec, settings, created_at, updated_at)
                 VALUES ($1, $2, $2, 'old', $3, 'services: {}', jsonb_build_object('env', $4::text, 'prefixNames', true), now(), '2020-01-01')`,
                [id, projectId, `old-${id}`, env],
            );
            await db.insert(deployments).values({
                id: deploymentId,
                clusterId,
                resourceId: id,
                name: "DeployResource",
                jobId: deploymentId,
                status: "ready",
            });
            await db.$client.query(
                "INSERT INTO resource_deployment_inputs (deployment_id, prefix, encrypted_env) VALUES ($1, '', $2)",
                [deploymentId, env],
            );

            return id;
        }

        async function stored(id: string) {
            const { rows } = await db.$client.query<{ saved: string; shipped: string }>(
                `SELECT r.settings->>'env' AS saved, i.encrypted_env AS shipped FROM resources r
                 JOIN deployments d ON d.resource_id = r.id
                 JOIN resource_deployment_inputs i ON i.deployment_id = d.id WHERE r.id = $1`,
                [id],
            );

            return rows[0]!;
        }

        it("encrypts saved Variables and deployments' copies once, keeping the rest", async () => {
            const env = 'TOKEN="it\'s $5 \\\\ é"\n';
            const id = await legacy(env);
            const empty = await legacy("");

            await encryptLegacyVariables(db);

            const first = await stored(id);

            expect(first.saved).toMatch(/^enc:v1:/u);
            expect(first.shipped).toMatch(/^enc:v1:/u);
            expect(await stored(empty)).toEqual({ saved: "", shipped: "" });

            const [row] = await db.select().from(resources).where(eq(resources.id, id));

            expect(row?.settings).toEqual({ env, prefixNames: true });
            expect(row?.updatedAt).toEqual(new Date("2020-01-01"));

            const [copy] = await db
                .select({ env: resourceDeploymentInputs.env })
                .from(resourceDeploymentInputs)
                .innerJoin(deployments, eq(deployments.id, resourceDeploymentInputs.deploymentId))
                .where(eq(deployments.resourceId, id));

            expect(copy?.env).toBe(env);

            await encryptLegacyVariables(db);
            expect(await stored(id)).toEqual(first);
        });

        it("leaves settings whose env isn't text alone", async () => {
            const id = await legacy("A=1\n");

            await db.$client.query(
                `UPDATE resources SET settings = '{"env": false}' WHERE id = $1`,
                [id],
            );
            await encryptLegacyVariables(db);

            const [row] = await db.select().from(resources).where(eq(resources.id, id));

            expect(row?.settings).toEqual({ env: false });
        });

        it("covers more rows than one batch", async () => {
            await db.$client.query(
                `INSERT INTO resources (id, project_id, environment_id, name, slug, settings, created_at, updated_at)
                 SELECT gen_random_uuid(), $1, $1, 'many', 'many-' || n, '{"env": "A=1"}', now(), now()
                 FROM generate_series(1, 501) n`,
                [projectId],
            );

            await encryptLegacyVariables(db);

            const { rows } = await db.$client.query(
                "SELECT 1 FROM resources WHERE settings->>'env' = 'A=1'",
            );

            expect(rows).toHaveLength(0);
        }, 30_000);

        it("leaves Variables saved while it runs alone", async () => {
            const id = await legacy("A=old\n");
            const lock = await db.$client.connect();

            await lock.query("BEGIN");
            await lock.query(
                `UPDATE resources SET settings = '{"env": "A=new\\n"}' WHERE id = $1`,
                [id],
            );

            const pass = encryptLegacyVariables(db);

            try {
                // It has read the old text by the time it waits for the row.
                await expect
                    .poll(async () => {
                        const { rows } = await db.$client.query(
                            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                             AND wait_event_type = 'Lock' AND query LIKE 'update "resources"%'`,
                        );

                        return rows.length;
                    })
                    .toBe(1);
            } finally {
                await lock.query("COMMIT");
                lock.release();
                await pass;
            }

            expect((await stored(id)).saved).toBe("A=new\n");
        });
    });
});
