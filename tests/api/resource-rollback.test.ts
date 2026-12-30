import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    clusters,
    deployments,
    environments,
    memberGrants,
    projects,
    resources,
    resourceDeploymentInputs,
} from "@clowder/db/schema/index";
import * as runtime from "@clowder/workflows/runtime";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { insertUserWithOrganization } from "../users";

describe("rolling back a resource", () => {
    const databaseName = `clowder_rollback_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;
    let organizationId: string;
    const enqueue = vi.spyOn(runtime, "queueResourceDeployment").mockResolvedValue();

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        organizationId = await insertUserWithOrganization(
            db,
            "deployer",
            "Deployer",
            "deployer@example.test",
        );
        // SAFETY: authorization reads only identity and active organization.

        context = {
            db,
            session: {
                user: { id: "deployer" },
                session: { activeOrganizationId: organizationId },
            },
        } as Context;
        await db.insert(clusters).values({
            id: clusterId,
            name: "Cluster",
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "secret",
            organizationId,
        });
        await db.insert(projects).values({ id: projectId, name: "Project", clusterId });
    }, 30_000);

    afterAll(async () => {
        enqueue.mockRestore();
        await db?.$client.end();

        if (admin) {
            await admin.$client.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
            await admin.$client.end();
        }
    });

    const compose = (image: string) => `services:\n  web:\n    image: ${image}\n`;

    async function resource(values: Partial<typeof resources.$inferInsert> = {}) {
        const resourceId = randomUUID();

        await db.insert(resources).values({
            id: resourceId,
            name: "web",
            projectId,
            environmentId: projectId,
            draftSpec: compose("app:2"),
            spec: compose("app:2"),
            settings: { env: "VERSION=2" },
            ...values,
        });

        return { projectId, resourceId };
    }

    let finished = Date.UTC(2026, 0, 1);

    /** A deployment that finished after every earlier one. */
    async function deployed(
        resourceId: string,
        values: Partial<typeof deployments.$inferInsert> = {},
        inputs: Partial<typeof resourceDeploymentInputs.$inferInsert> = {},
    ) {
        const id = randomUUID();
        finished += 1000;

        await db.insert(deployments).values({
            id,
            jobId: id,
            clusterId,
            resourceId,
            name: "DeployResource",
            status: "ready",
            spec: compose("app:1"),
            metadata: { source: "docker", trigger: "manual", environmentId: projectId },
            createdAt: new Date(finished),
            finishedAt: new Date(finished),
            ...values,
        });
        await db
            .insert(resourceDeploymentInputs)
            .values({ deploymentId: id, prefix: "web-slug", env: "VERSION=1", ...inputs });

        return id;
    }

    const rollback = (
        input: Awaited<ReturnType<typeof resource>>,
        deploymentId: string,
        as = context,
    ) => call(resourcesRouter.rollback, { ...input, deploymentId }, { context: as });

    const stored = async (id: string) =>
        (await db.select().from(resources).where(eq(resources.id, id)))[0]!;

    it("deploys what an earlier deployment shipped and makes it the draft", async () => {
        const input = await resource({
            draftSpec: compose("app:3"),
            draftConfigFiles: { "site.css": "staged" },
        });

        const target = await deployed(
            input.resourceId,
            {
                metadata: {
                    source: "docker",
                    trigger: "webhook",
                    environmentId: projectId,
                    configOverrides: ["site.css"],
                    images: { web: "app:1" },
                },
            },
            { configFiles: { "site.css": "old", "other.css": "not edited" } },
        );

        await deployed(input.resourceId, { spec: compose("app:2") }, { env: "VERSION=2" });

        const { id } = await rollback(input, target);

        expect(enqueue).toHaveBeenLastCalledWith(id);
        expect(await stored(input.resourceId)).toMatchObject({
            // What runs only changes once the deployment is ready.
            spec: compose("app:2"),
            draftSpec: compose("app:1"),
            draftConfigFiles: { "site.css": "old" },
            settings: { env: "VERSION=1", prefixNames: true },
        });

        const deployment = await db.query.deployments.findFirst({ where: { id } });

        expect(deployment).toMatchObject({ status: "queued", spec: compose("app:1") });
        expect(deployment?.metadata).toEqual({
            source: "docker",
            trigger: "manual",
            environmentId: projectId,
            configOverrides: ["site.css"],
        });
        expect(
            await db.query.resourceDeploymentInputs.findFirst({ where: { deploymentId: id } }),
        ).toMatchObject({
            env: "VERSION=1",
            configFiles: { "site.css": "old", "other.css": "not edited" },
            recreate: false,
        });
    });

    it("changes nothing while another deployment is active", async () => {
        const input = await resource();
        const target = await deployed(input.resourceId);
        await deployed(input.resourceId, { status: "running", finishedAt: null });
        const before = await stored(input.resourceId);

        await expect(rollback(input, target)).rejects.toThrow("already has an active deployment");
        expect(await stored(input.resourceId)).toEqual(before);
    });

    it("only goes back to a successful deployment of the same resource", async () => {
        const input = await resource();
        const other = await resource();
        await deployed(input.resourceId);
        const failed = await deployed(input.resourceId, { status: "failed" });
        const elsewhere = await deployed(other.resourceId);

        for (const id of [failed, elsewhere])
            await expect(rollback(input, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it.each([
        ["a database", { type: "database" }, "database can't be rolled back"],
        [
            "a Kubernetes database",
            { type: "manifests", settings: { engine: "postgresql" } },
            "database can't be rolled back",
        ],
        ["one staged for deletion", { pendingDelete: true }, "staged for deletion"],
    ])("refuses %s", async (_name, values, message) => {
        const input = await resource(values);

        await expect(rollback(input, await deployed(input.resourceId))).rejects.toThrow(message);
    });

    it("refuses a deployment with other volume names, which would swap the data", async () => {
        const input = await resource();
        const target = await deployed(input.resourceId, {}, { prefix: "" });
        await deployed(input.resourceId);

        await expect(rollback(input, target)).rejects.toThrow("named its services and volumes");
    });

    it("refuses Variables that can't be decrypted", async () => {
        const input = await resource();
        const target = await deployed(input.resourceId);
        const before = await stored(input.resourceId);

        await db.$client.query(
            "UPDATE resource_deployment_inputs SET encrypted_env = 'enc:v1:AAAA.AAAA.AAAA.AAAA' WHERE deployment_id = $1",
            [target],
        );

        await expect(rollback(input, target)).rejects.toThrow("can't be decrypted");
        expect(await stored(input.resourceId)).toEqual(before);
    });

    it("refuses Clowder's own services", async () => {
        const internal = randomUUID();
        await db
            .insert(projects)
            .values({ id: internal, name: "Internal", clusterId, isInternal: true });
        const input = await resource({ projectId: internal, environmentId: internal });
        const target = await deployed(input.resourceId);

        await expect(rollback({ ...input, projectId: internal }, target)).rejects.toThrow(
            "own services",
        );
    });

    it("refuses what ran in another environment", async () => {
        const input = await resource();

        const target = await deployed(input.resourceId, {
            metadata: { source: "docker", trigger: "manual", environmentId: randomUUID() },
        });

        await expect(rollback(input, target)).rejects.toThrow("ran in another environment");
    });

    it("refuses one deployed from Git before the commit was recorded", async () => {
        const input = await resource();

        const target = await deployed(input.resourceId, {
            metadata: { source: "github", trigger: "manual", environmentId: projectId },
        });

        await expect(rollback(input, target)).rejects.toThrow("what it deployed from Git");
    });

    it.each(["spec", "draftSpec"] as const)(
        "refuses to bring back a service whose volume moved along with it (%s)",
        async (lacks) => {
            const withDb = `${compose("app:1")}  db:\n    image: postgres\n    volumes: ["data:/data"]\nvolumes:\n  data: {}\n`;

            const input = await resource({
                slug: `stack-${lacks.toLowerCase()}`,
                spec: withDb,
                draftSpec: withDb,
                [lacks]: compose("app:1"),
            });

            const prefix = `stack-${lacks.toLowerCase()}`;
            const target = await deployed(input.resourceId, { spec: withDb }, { prefix });

            const moved = await resource({
                name: "moved-db",
                draftSpec: `services:\n  db:\n    image: postgres\n    volumes: ["data:/data"]\nvolumes:\n  data:\n    name: ${prefix}-data\n`,
            });

            await expect(rollback(input, target)).rejects.toThrow('"moved-db" now uses one');

            // A preview's volumes are its own, whatever its Compose file names them.
            const preview = randomUUID();
            await db.insert(environments).values({
                id: preview,
                projectId,
                name: `preview-${lacks}`,
                pullRequest: {
                    connectionId: randomUUID(),
                    repositoryUrl: "https://example.test/a.git",
                    number: "1",
                },
            });
            await db
                .update(resources)
                .set({ environmentId: preview })
                .where(eq(resources.id, moved.resourceId));
            await expect(rollback(input, target)).resolves.toMatchObject({ status: "queued" });
        },
    );

    it.each([
        [
            "a mount inherited through a merge",
            'x-db: &db\n  volumes: ["data:/data"]\nservices:\n  db:\n    <<: *db\n    image: postgres\nvolumes:\n  data:\n    name: shared-data\n',
            compose("app:2"),
        ],
        [
            "a volume that was renamed since",
            'services:\n  db:\n    image: postgres\n    volumes: ["data:/data"]\nvolumes:\n  data:\n    name: shared-data\n',
            'services:\n  db:\n    image: postgres\n    volumes: ["data:/data"]\nvolumes:\n  data:\n    name: new-data\n',
        ],
    ])("refuses %s when another resource is being deployed on it", async (_name, old, now) => {
        const input = await resource({ spec: now, draftSpec: now });
        const target = await deployed(input.resourceId, { spec: old });
        const other = await resource({ name: "other-db" });

        // Its draft changed after the deployment was queued.
        await deployed(other.resourceId, {
            status: "queued",
            finishedAt: null,
            spec: 'services:\n  db:\n    image: postgres\n    volumes: ["data:/data"]\nvolumes:\n  data:\n    name: shared-data\n',
        });

        await expect(rollback(input, target)).rejects.toThrow('"other-db" now uses one');

        for (const { resourceId } of [input, other])
            await db.delete(resources).where(eq(resources.id, resourceId));
    });

    it("recreates Kubernetes pods, which keep a ConfigMap's old values otherwise", async () => {
        const spec = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: web\n";
        const input = await resource({ type: "manifests", settings: null, spec, draftSpec: spec });

        const { id } = await rollback(
            input,
            await deployed(input.resourceId, { spec }, { env: "" }),
        );

        expect(
            await db.query.resourceDeploymentInputs.findFirst({ where: { deploymentId: id } }),
        ).toMatchObject({ recreate: true });
    });

    it("refuses unprefixed names another resource took", async () => {
        const settings = { prefixNames: false };

        const input = await resource({
            settings,
            spec: "services:\n  api:\n    image: api\n",
            draftSpec: "services:\n  api:\n    image: api\n",
        });

        const target = await deployed(input.resourceId, {}, { prefix: "" });
        await resource({ name: "split", settings });

        await expect(rollback(input, target)).rejects.toThrow('"split" runs services');
    });

    describe("as a member", () => {
        const userId = randomUUID();
        const memberId = randomUUID();
        let member: Context;

        async function grant(resourceActions: ("read" | "deploy" | "write")[]) {
            await db.delete(memberGrants);
            await db.insert(memberGrants).values({
                memberId,
                permissions: { resources: resourceActions },
                projectId,
            });
        }

        beforeAll(async () => {
            await db.$client.query(
                `INSERT INTO "user" (id, name, email) VALUES ($1, 'Member', 'member@example.test')`,
                [userId],
            );
            await db.$client.query(
                `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'member', now())`,
                [memberId, organizationId, userId],
            );

            // SAFETY: authorization reads only identity and active organization.
            member = {
                db,
                session: {
                    user: { id: userId },
                    session: { activeOrganizationId: organizationId },
                },
            } as Context;
        });

        it("takes the permission to edit as well as to deploy", async () => {
            const input = await resource();
            const target = await deployed(input.resourceId);

            await grant(["read", "deploy"]);
            await expect(rollback(input, target, member)).rejects.toThrow("permission to edit");

            await grant(["read", "deploy", "write"]);
            await expect(rollback(input, target, member)).resolves.toBeDefined();
        });

        it("doesn't hand over Variables from before environments were recorded", async () => {
            const input = await resource();

            const target = await deployed(input.resourceId, {
                metadata: { source: "docker", trigger: "manual" },
            });

            await grant(["read", "deploy", "write"]);
            await expect(rollback(input, target, member)).rejects.toThrow("whole organization");
            await expect(rollback(input, target)).resolves.toBeDefined();
        });

        it("doesn't bring back a reference in manifests they couldn't add", async () => {
            const otherProjectId = randomUUID();
            await db.insert(projects).values({ id: otherProjectId, name: "Private", clusterId });

            const secret = await resource({
                name: "secret",
                projectId: otherProjectId,
                environmentId: otherProjectId,
                settings: { env: "PASSWORD=hunter2" },
            });

            const manifests = (value: string) =>
                `apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\nspec:\n  containers:\n    - name: web\n      image: app\n      env:\n        - name: PASSWORD\n          value: "${value}"\n`;

            const input = await resource({
                type: "manifests",
                settings: null,
                spec: manifests("none"),
                draftSpec: manifests("none"),
            });

            const target = await deployed(
                input.resourceId,
                { spec: manifests(`{{ ${secret.resourceId}.PASSWORD }}`) },
                { env: "" },
            );

            await grant(["read", "deploy", "write"]);
            await expect(rollback(input, target, member)).rejects.toMatchObject({
                code: "FORBIDDEN",
            });
        });
    });
});
