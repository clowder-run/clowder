import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { resourceBuilder } from "@clowder/db/builders";
import {
    builders,
    clusters,
    deployments,
    gitConnections,
    projects,
    resources,
} from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { parse } from "yaml";
import type { Context } from "../../packages/api/src/context";
import { insertResourceDeployment } from "../../packages/api/src/resources/deployment";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import {
    builderCompose,
    builderSettings,
    updateBuilderCompose,
} from "../../packages/uncloud/src/builder";
import { isString } from "../../packages/uncloud/src/guards";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

describe("builders API", () => {
    const databaseName = `clowder_builders_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const otherClusterId = randomUUID();
    const projectId = randomUUID();
    const resourceId = randomUUID();
    const gitConnectionId = randomUUID();
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let owner: Context;
    let stranger: Context;
    // What the fake sidecar was asked to delete, and the volume it still has.
    const deleted: string[] = [];
    let machineState = "Up";

    const server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://sidecar.test");

        const reply = (status: number, body: string) => {
            response.writeHead(status, { "Content-Type": "application/json" });
            response.end(body);
        };

        if (request.method === "DELETE") {
            deleted.push(url.pathname);
            response.writeHead(204);
            response.end();
        } else if (url.pathname === "/api/v1/machines")
            reply(
                200,
                JSON.stringify({ items: [{ id: "a", name: "hazel", state: machineState }] }),
            );
        else if (url.pathname === "/api/v1/volumes")
            reply(
                200,
                JSON.stringify({
                    items: [{ machineId: "a", machineName: "hazel", volume: {} }],
                }),
            );
        else reply(404, JSON.stringify({ error: "not found" }));
    });

    function context(userId: string, organizationId: string) {
        // SAFETY: authorization reads only identity and active organization.
        return {
            db,
            session: { user: { id: userId }, session: { activeOrganizationId: organizationId } },
        } as Context;
    }

    const list = () => call(clusterRouter.listBuilders, { clusterId }, { context: owner });

    const create = (name: string, extra: { runtime?: string; cacheGb?: number } = {}) =>
        call(
            clusterRouter.createBuilder,
            { clusterId, name, machine: "hazel", ...extra },
            { context: owner },
        );

    /** Settles a builder's deployment, as the worker would. */
    const finish = (id: string) =>
        db
            .update(deployments)
            .set({ status: "ready", finishedAt: new Date() })
            .where(eq(deployments.id, id));

    async function queueDeploy(draftSpec: string, git = true) {
        const [resource] = await db
            .update(resources)
            .set({
                draftSpec,
                gitConnectionId: git ? gitConnectionId : null,
                gitSource: git
                    ? {
                          repositoryUrl: "https://github.com/acme/shop.git",
                          branch: "main",
                          path: "compose.yaml",
                          revision: "a".repeat(40),
                          blob: "b".repeat(40),
                          message: "Build the shop",
                          tree: "c".repeat(40),
                          autoDeploy: false,
                          watchPath: ".",
                      }
                    : null,
            })
            .where(eq(resources.id, resourceId))
            .returning();

        return db.transaction((tx) =>
            insertResourceDeployment(tx, resource!, clusterId, false, {
                source: "github",
                trigger: "manual",
            }),
        );
    }

    beforeAll(async () => {
        vi.stubEnv("APP_SECRET", "builders-integration-test-secret-at-least-32-bytes");
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        vi.stubEnv("DATABASE_URL", url.toString());
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const organizationId = await insertUserWithOrganization(db, "owner", "Owner", "o@x.test");
        const other = await insertUserWithOrganization(db, "other", "Other", "s@x.test");
        owner = context("owner", organizationId);
        stranger = context("other", other);

        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();

        if (!address || isString(address)) throw new Error("No test sidecar address");
        const sidecarUrl = `http://127.0.0.1:${address.port}`;

        await db.insert(gitConnections).values({
            id: gitConnectionId,
            name: "Shop",
            organizationId,
            provider: "github",
            serverUrl: "https://github.com",
        });
        await db.insert(clusters).values([
            { id: clusterId, name: "Garden", sidecarUrl, sidecarToken: "secret", organizationId },
            {
                id: otherClusterId,
                name: "Other",
                sidecarUrl,
                sidecarToken: "secret",
                organizationId,
            },
        ]);
        await db.insert(projects).values({ id: projectId, name: "Project", clusterId });
        await db
            .insert(resources)
            .values({ id: resourceId, projectId, environmentId: projectId, name: "Shop" });
    }, 30_000);

    afterAll(async () => {
        server.closeAllConnections();
        server.close();
        await db?.$client.end();

        if (admin) {
            await dropTestDatabase(admin, databaseName);
            await admin.$client.end();
        }

        vi.unstubAllEnvs();
    });

    it("refuses to queue a build without Git, without a builder or with an unsupported option", async () => {
        const build = "services:\n  web:\n    build: .\n";

        await expect(queueDeploy(build, false)).rejects.toThrow("connected to a Git repository");
        await expect(queueDeploy(build)).rejects.toThrow("Add a builder");
        await expect(
            queueDeploy("services:\n  web:\n    build: { context: ., ssh: [default] }\n"),
        ).rejects.toThrow("build.ssh");
    });

    it("creates builders as queued resources of the internal project, the first as default", async () => {
        const first = await create("Fast builder");

        await expect(create("Elsewhere", { runtime: "run c" })).rejects.toThrow();
        await expect(
            call(
                clusterRouter.createBuilder,
                { clusterId, name: "Lost", machine: "nowhere" },
                { context: owner },
            ),
        ).rejects.toThrow("no machine named nowhere");

        const second = await create("Isolated", { runtime: "runsc", cacheGb: 25 });

        expect(await list()).toMatchObject([
            {
                id: first.id,
                machine: "hazel",
                runtime: null,
                cacheGb: 10,
                isDefault: true,
                deployment: { id: first.deploymentId, status: "queued" },
            },
            { id: second.id, runtime: "runsc", cacheGb: 25, isDefault: false },
        ]);

        const [deployment] = await db
            .select()
            .from(deployments)
            .where(eq(deployments.id, second.deploymentId));

        expect(deployment?.name).toBe("DeployResource");
        expect(parse(deployment!.spec!).services.buildkit).toMatchObject({
            runtime: "runsc",
            "x-machines": "hazel",
        });

        await expect(
            call(clusterRouter.listBuilders, { clusterId }, { context: stranger }),
        ).rejects.toThrow("Cluster not found.");
    });

    it("builds on the resource's choice, else the default", async () => {
        const [first, second] = await list();
        const chosen = async () => (await resourceBuilder(db, clusterId, resourceId))?.id;

        expect(await chosen()).toBe(first!.id);

        await call(
            resourcesRouter.setBuilder,
            { projectId, resourceId, builderId: second!.id },
            { context: owner },
        );
        expect(await chosen()).toBe(second!.id);
        // A resource moved to another cluster doesn't build on its old one.
        expect(await resourceBuilder(db, otherClusterId, resourceId)).toBeNull();

        await call(
            resourcesRouter.setBuilder,
            { projectId, resourceId, builderId: null },
            { context: owner },
        );
        expect(await chosen()).toBe(first!.id);

        await call(
            clusterRouter.setDefaultBuilder,
            { clusterId, builderId: second!.id },
            { context: owner },
        );
        expect(await chosen()).toBe(second!.id);
        expect((await list()).map(({ id }) => id)).toEqual([second!.id, first!.id]);

        await expect(
            call(
                resourcesRouter.setBuilder,
                { projectId, resourceId, builderId: randomUUID() },
                { context: owner },
            ),
        ).rejects.toThrow("Builder not found.");
        await expect(
            call(
                resourcesRouter.setBuilder,
                { projectId, resourceId, builderId: first!.id },
                { context: stranger },
            ),
        ).rejects.toThrow("Project not found.");

        const queued = await queueDeploy("services:\n  web:\n    build: .\n");

        // The worker checks out from what the resource had when the deployment was queued.
        expect(
            (await db.query.deployments.findFirst({ where: { id: queued } }))?.metadata?.git,
        ).toEqual({
            connectionId: gitConnectionId,
            repositoryUrl: "https://github.com/acme/shop.git",
            branch: "main",
            path: "compose.yaml",
            revision: "a".repeat(40),
        });

        await finish(queued);

        // Only interpolation tells whether this one builds, so the worker still needs the source.
        const interpolated = await queueDeploy(
            "services:\n  web:\n    build: .\n    image: app\n    pull_policy: ${POLICY:-build}\n",
        );

        expect(
            (await db.query.deployments.findFirst({ where: { id: interpolated } }))?.metadata?.git,
        ).toMatchObject({ connectionId: gitConnectionId });
        await finish(interpolated);
    });

    it("keeps edits to a builder's Compose file when its settings change", () => {
        const before = { runtime: null, cacheGb: 10 };

        const edited = builderCompose({ ...before, machine: "hazel" })
            .replace("privileged: true", "privileged: true # needed\n    mem_limit: 4g")
            .replace("- --oci-worker-gc\n", "- --oci-worker-gc\n      - --debug\n");

        expect(updateBuilderCompose(edited, before, before)).toBe(edited);

        const after = { runtime: "runsc", cacheGb: 25 };
        const changed = updateBuilderCompose(edited, before, after);
        expect(changed).toContain("# needed");
        expect(parse(changed).services.buildkit).toEqual({
            ...parse(builderCompose({ ...after, machine: "hazel" })).services.buildkit,
            mem_limit: "4g",
            command: ["--oci-worker-gc", "--debug", "--oci-worker-gc-keepstorage=25000,0,25000"],
        });
        expect(parse(updateBuilderCompose(changed, after, before))).toEqual(parse(edited));

        // Someone's own entrypoint outlives the runtime.
        const own = edited.replace(
            "privileged: true",
            "entrypoint: [/setup.sh]\n    privileged: true",
        );

        const isolated = updateBuilderCompose(own, before, after);
        expect(parse(isolated).services.buildkit.entrypoint).toEqual(["/setup.sh"]);
        expect(parse(updateBuilderCompose(isolated, after, before))).toEqual(parse(own));

        // What was edited in the file wins over the saved settings.
        expect(builderSettings(changed, before)).toEqual(after);
        expect(builderSettings(edited, after)).toEqual(before);
        expect(builderSettings("services: [", after)).toEqual(after);

        expect(() => updateBuilderCompose("services: {}", before, after)).toThrow(
            "no valid buildkit service",
        );
    });

    it("redeploys a changed builder, and removes one with its services and cache", async () => {
        const [builder, other] = await list();

        const update = () =>
            call(
                clusterRouter.updateBuilder,
                { clusterId, builderId: builder!.id, runtime: "", cacheGb: 50 },
                { context: owner },
            );

        // Its first deployment is still queued.
        await expect(update()).rejects.toThrow("active deployment");
        expect((await list())[0]).toMatchObject({ runtime: "runsc", cacheGb: 25 });

        await finish(builder!.deployment!.id);
        const { deploymentId } = await update();
        expect((await list())[0]).toMatchObject({
            runtime: null,
            cacheGb: 50,
            deployment: { id: deploymentId },
        });

        const [saved] = await db.select().from(resources).where(eq(resources.id, builder!.id));
        expect(parse(saved!.draftSpec!).services.buildkit).not.toHaveProperty("runtime");

        // A runtime someone wrote as an expression stays when only the cache limit changes.
        const expression = "${RUNTIME:-runsc}";

        await finish(deploymentId);
        await db
            .update(resources)
            .set({
                draftSpec: updateBuilderCompose(
                    saved!.draftSpec!,
                    { runtime: null, cacheGb: 50 },
                    { runtime: expression, cacheGb: 50 },
                ),
            })
            .where(eq(resources.id, builder!.id));
        expect((await list())[0]).toMatchObject({ runtime: expression, cacheGb: 50 });

        const updateTo = (runtime: string) =>
            call(
                clusterRouter.updateBuilder,
                { clusterId, builderId: builder!.id, runtime, cacheGb: 60 },
                { context: owner },
            );

        await expect(updateTo("${OTHER}")).rejects.toThrow("Enter a runtime name");
        const { deploymentId: latest } = await updateTo(expression);
        expect((await list())[0]).toMatchObject({ runtime: expression, cacheGb: 60 });

        const remove = () =>
            call(
                clusterRouter.removeBuilder,
                { clusterId, builderId: builder!.id },
                { context: owner },
            );

        await expect(remove()).rejects.toThrow("is deploying");
        await finish(latest);

        // Another resource's build holds the builder's deploy lock shared.
        const build = await db.$client.connect();
        const key = `stoat:resource-deploy:${clusterId}:resource:${builder!.id}`;
        await build.query("SELECT pg_advisory_lock_shared(hashtextextended($1, 0))", [key]);

        try {
            await expect(remove()).rejects.toThrow("is still deploying or building images");
        } finally {
            // Unlocked first: a pooled session keeps its advisory locks.
            await build.query("SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))", [key]);
            build.release();
        }

        const [resource] = await db
            .select({ slug: resources.slug })
            .from(resources)
            .where(eq(resources.id, builder!.id));

        // Its cache may be on a machine that doesn't answer, so BuildKit stays too.
        machineState = "Down";
        await expect(remove()).rejects.toThrow("hazel isn't online");
        expect(deleted).toEqual([]);
        machineState = "Up";
        await remove();

        expect(deleted).toEqual([
            `/api/v1/services/${resource!.slug}-buildkit`,
            `/api/v1/machines/hazel/volumes/${resource!.slug}-cache`,
        ]);
        expect(await db.select().from(builders)).toHaveLength(1);
        // The one left is the default without being marked.
        expect(await list()).toMatchObject([{ id: other!.id, isDefault: true }]);
    });
});
