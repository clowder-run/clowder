import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    clusters,
    deployments,
    member,
    projects,
    resourceDeploymentInputs,
    resourceGroups,
    resources,
    user,
} from "@clowder/db/schema/index";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { environmentsRouter } from "../../packages/api/src/routers/environments";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

describe("environments API (PostgreSQL)", () => {
    const databaseName = `clowder_environments_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    const webId = randomUUID();
    const dbId = randomUUID();
    const caddyLikeId = randomUUID();

    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;

    const row = async (id: string) =>
        (await db.select().from(resources).where(eq(resources.id, id)))[0]!;

    const inEnvironment = (environmentId: string) =>
        db.select().from(resources).where(eq(resources.environmentId, environmentId));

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
            name: "Main",
            organizationId,
            sidecarUrl: "http://127.0.0.1:9",
            sidecarToken: "t",
        });
        await db.insert(projects).values({ id: projectId, clusterId, name: "Shop" });
        await db.insert(resources).values([
            {
                id: dbId,
                projectId,
                environmentId: projectId,
                name: "db",
                spec: "services:\n  postgres:\n    image: postgres\n",
                settings: { prefixNames: true, env: "PASSWORD=secret" },
            },
            {
                id: webId,
                projectId,
                environmentId: projectId,
                name: "web",
                draftSpec: "services:\n  web:\n    image: web:1\n",
                settings: { prefixNames: true, env: `DB={{ ${dbId}.POSTGRES_INTERNAL_HOST }}` },
            },
            {
                id: caddyLikeId,
                projectId,
                environmentId: projectId,
                name: "proxy",
                spec: "services:\n  proxy:\n    image: proxy\n",
                settings: { prefixNames: false },
            },
        ]);
    });

    afterAll(async () => {
        await db?.$client.end();

        if (admin) {
            await dropTestDatabase(admin, databaseName);
            await admin.$client.end();
        }
    });

    it("gives every project a production environment with its id", async () => {
        expect(await call(environmentsRouter.listEnvironments, { projectId }, { context })).toEqual(
            [
                {
                    id: projectId,
                    name: "production",
                    namespace: null,
                    parentId: null,
                    isPreview: false,
                    hasPreviews: false,
                },
            ],
        );
    });

    it("forks an environment, syncs it from its parent, and keeps lists apart", async () => {
        const staging = await call(
            environmentsRouter.createEnvironment,
            { projectId, name: "staging", forkFromId: projectId },
            { context },
        );

        const copies = await inEnvironment(staging.id);
        const copyOf = (id: string) => copies.find((copy) => copy.forkedFromId === id)!;

        expect(copies).toHaveLength(3);
        // Unprefixed names would take over production's services on the same cluster.
        expect(copyOf(caddyLikeId).settings).toMatchObject({ prefixNames: true });
        // References point at the copies, so staging's web reads staging's database.
        expect(copyOf(webId).settings).toMatchObject({
            env: `DB={{ ${copyOf(dbId).id}.POSTGRES_INTERNAL_HOST }}`,
        });
        expect(copyOf(webId).slug).not.toBe((await row(webId)).slug);

        const listed = await call(
            resourcesRouter.listResources,
            { projectId, environmentId: staging.id },
            { context },
        );

        expect(listed.map((resource) => resource.id).toSorted()).toEqual(
            copies.map((copy) => copy.id).toSorted(),
        );
        expect(await call(resourcesRouter.listResources, { projectId }, { context })).toHaveLength(
            3,
        );

        // Production changes: web gets a new image and a variable, db is deleted.
        await db
            .update(resources)
            .set({
                draftSpec: "services:\n  web:\n    image: web:2\n",
                settings: {
                    prefixNames: true,
                    env: `DB={{ ${dbId}.POSTGRES_INTERNAL_HOST }}\nNEW=1\nPROXY={{ ${caddyLikeId}.PROXY_INTERNAL_HOST }}`,
                },
            })
            .where(eq(resources.id, webId));
        await db
            .update(resources)
            .set({ settings: { env: "OWN=1" } })
            .where(eq(resources.id, copyOf(webId).id));
        await db.delete(resources).where(eq(resources.id, dbId));

        await call(
            environmentsRouter.syncEnvironment,
            { projectId, environmentId: staging.id },
            { context },
        );

        const web = await row(copyOf(webId).id);

        expect(web.draftSpec).toContain("web:2");
        // Its own values stay; only the parent's new keys arrive.
        expect(web.settings).toMatchObject({ env: expect.stringContaining("OWN=1") });
        expect(web.settings).toMatchObject({ env: expect.stringContaining("NEW=1") });
        // A new reference reads staging's copy, never production's resource.
        expect(web.settings).toMatchObject({
            env: expect.stringContaining(`{{ ${copyOf(caddyLikeId).id}.PROXY_INTERNAL_HOST }}`),
        });
        expect((await row(copyOf(dbId).id)).pendingDelete).toBe(true);
        // An unchanged resource keeps a deployable draft.
        expect((await row(copyOf(caddyLikeId).id)).draftSpec).toBe(
            "services:\n  proxy:\n    image: proxy\n",
        );

        // Saving its current name is not a duplicate.
        await expect(
            call(
                environmentsRouter.renameEnvironment,
                { projectId, environmentId: staging.id, name: "staging" },
                { context },
            ),
        ).resolves.toMatchObject({ name: "staging" });
    });

    it("keeps two groups of the same name apart when it syncs", async () => {
        const group = async (parentId: string) => {
            const id = randomUUID();

            await db.insert(resourceGroups).values({
                id,
                projectId,
                environmentId: parentId,
                name: "Chatwoot",
            });

            const [member] = await db
                .insert(resources)
                .values({
                    id: randomUUID(),
                    name: "chatwoot",
                    slug: `chatwoot-${id.slice(0, 6)}`,
                    type: "compose",
                    projectId,
                    environmentId: parentId,
                    groupId: id,
                    draftSpec: "services:\n  chatwoot:\n    image: chatwoot\n",
                })
                .returning();

            return member!.id;
        };

        const first = await group(projectId);

        const fork = await call(
            environmentsRouter.createEnvironment,
            { projectId, name: "groups", forkFromId: projectId },
            { context },
        );

        const second = await group(projectId);

        await call(
            environmentsRouter.syncEnvironment,
            { projectId, environmentId: fork.id },
            { context },
        );

        const copies = await inEnvironment(fork.id);
        const groupOf = (id: string) => copies.find((copy) => copy.forkedFromId === id)?.groupId;

        expect(groupOf(first)).toBeTruthy();
        expect(groupOf(second)).toBeTruthy();
        expect(groupOf(second)).not.toBe(groupOf(first));

        await db.delete(resources).where(inArray(resources.id, [first, second]));
    });

    it("refuses dropping the prefix in a forked environment when names collide", async () => {
        const fork = await call(
            environmentsRouter.createEnvironment,
            { projectId, name: "preview", forkFromId: projectId },
            { context },
        );

        const proxy = (await inEnvironment(fork.id)).find(
            (copy) => copy.forkedFromId === caddyLikeId,
        )!;

        await expect(
            call(
                resourcesRouter.updateSettings,
                { projectId, resourceId: proxy.id, prefixNames: false },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("forks a Git resource without its auto-deploy", async () => {
        const project = randomUUID();

        await db.insert(projects).values({ id: project, clusterId, name: "Git" });
        await db.insert(resources).values({
            id: randomUUID(),
            projectId: project,
            environmentId: project,
            name: "app",
            spec: "services:\n  app:\n    image: app\n",
            gitSource: {
                repositoryUrl: "https://git.invalid/app.git",
                branch: "main",
                path: "compose.yaml",
                revision: "abc",
                message: "init",
                blob: "b",
                tree: "t",
                autoDeploy: true,
                watchPath: ".",
            },
        });

        const fork = await call(
            environmentsRouter.createEnvironment,
            { projectId: project, name: "staging", forkFromId: project },
            { context },
        );

        const [copy] = await inEnvironment(fork.id);

        // Pushes deploy production only; the fork deploys when applied.
        expect(copy!.gitSource).toMatchObject({ revision: "abc", autoDeploy: false });
    });

    it("refuses dropping the prefix over names a deploy still runs unprefixed", async () => {
        const project = randomUUID();
        const apiId = randomUUID();

        await db.insert(projects).values({ id: project, clusterId, name: "Live" });
        await db.insert(resources).values({
            id: apiId,
            projectId: project,
            environmentId: project,
            name: "api",
            spec: "services:\n  api:\n    image: api\n",
            // Prefixed again, but not applied: the cluster still runs `api`.
            settings: { prefixNames: true },
        });

        const deploymentId = randomUUID();

        await db.insert(deployments).values({
            id: deploymentId,
            clusterId,
            resourceId: apiId,
            name: "DeployResource",
            jobId: deploymentId,
            status: "ready",
            spec: "services:\n  api:\n    image: api\n",
        });
        await db.insert(resourceDeploymentInputs).values({ deploymentId, prefix: "" });

        const fork = await call(
            environmentsRouter.createEnvironment,
            { projectId: project, name: "preview", forkFromId: project },
            { context },
        );

        const [copy] = await inEnvironment(fork.id);

        await expect(
            call(
                resourcesRouter.updateSettings,
                { projectId: project, resourceId: copy!.id, prefixNames: false },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        // The same collision check applies to non-forked (production) resources as well.
        const secondId = randomUUID();
        await db.insert(resources).values({
            id: secondId,
            projectId: project,
            environmentId: project,
            name: "api-two",
            spec: "services:\n  api:\n    image: api\n",
            settings: { prefixNames: true },
        });

        await expect(
            call(
                resourcesRouter.updateSettings,
                { projectId: project, resourceId: secondId, prefixNames: false },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("names the resource whose broken manifests stop a sync", async () => {
        const project = randomUUID();

        await db.insert(projects).values({ id: project, clusterId, name: "Kube" });
        await db.insert(resources).values({
            id: randomUUID(),
            projectId: project,
            environmentId: project,
            name: "web",
            type: "manifests",
            draftSpec: "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: web\n",
        });

        const fork = await call(
            environmentsRouter.createEnvironment,
            { projectId: project, name: "staging", forkFromId: project },
            { context },
        );

        await db
            .update(resources)
            .set({ draftSpec: "kind: [" })
            .where(eq(resources.environmentId, fork.id));

        await expect(
            call(
                environmentsRouter.syncEnvironment,
                { projectId: project, environmentId: fork.id },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining('"web"') });
    });

    it("refuses deleting production and a taken name", async () => {
        await expect(
            call(
                environmentsRouter.deleteEnvironment,
                { projectId, environmentId: projectId },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await expect(
            call(environmentsRouter.createEnvironment, { projectId, name: "staging" }, { context }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("streams the list when an environment is created, renamed or deleted", async () => {
        const project = randomUUID();

        await db.insert(projects).values({ id: project, clusterId, name: "Live" });

        const controller = new AbortController();

        const stream = await call(
            environmentsRouter.watchEnvironments,
            { projectId: project },
            { context, signal: controller.signal },
        );

        const names = async () =>
            (await stream.next()).value?.map(({ name }: { name: string }) => name);

        try {
            expect(await names()).toEqual(["production"]);

            // Already waiting, so a wake by another project would read the list before staging exists.
            const created = names();

            await db.insert(projects).values({ id: randomUUID(), clusterId, name: "Other" });

            const { id: environmentId } = await call(
                environmentsRouter.createEnvironment,
                { projectId: project, name: "staging" },
                { context },
            );

            expect(await created).toEqual(["production", "staging"]);

            await call(
                environmentsRouter.renameEnvironment,
                { projectId: project, environmentId, name: "qa" },
                { context },
            );
            expect(await names()).toEqual(["production", "qa"]);

            await call(
                environmentsRouter.deleteEnvironment,
                { projectId: project, environmentId },
                { context },
            );
            expect(await names()).toEqual(["production"]);
        } finally {
            controller.abort();
            await stream.return(undefined);
        }

        const hidden = await call(
            environmentsRouter.watchEnvironments,
            { projectId: randomUUID() },
            { context },
        );

        await expect(hidden.next()).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("stops streaming to someone removed from the organization", async () => {
        const project = randomUUID();

        await db.insert(projects).values({ id: project, clusterId, name: "Left" });
        await db
            .insert(user)
            .values({ id: "leaver", name: "Leaver", email: "leaver@example.test" });

        const organizationId = context.session!.session.activeOrganizationId!;

        await db.insert(member).values({
            id: randomUUID(),
            organizationId,
            userId: "leaver",
            role: "member",
            createdAt: new Date(),
        });

        // SAFETY: as above, only identity and active organization are read.
        const leaver = {
            db,
            session: { user: { id: "leaver" }, session: { activeOrganizationId: organizationId } },
        } as Context;

        const stream = await call(
            environmentsRouter.watchEnvironments,
            { projectId: project },
            { context: leaver },
        );

        await stream.next();
        await db.delete(member).where(eq(member.userId, "leaver"));
        await call(
            environmentsRouter.createEnvironment,
            { projectId: project, name: "secret" },
            { context },
        );

        await expect(stream.next()).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
});
