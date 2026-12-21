import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { call, walkProcedureContractsSync, type AnyProcedure } from "@orpc/server";
import { createDb } from "@clowder/db";
import { memberScopeCatalog, type MemberPermissions } from "@clowder/db/api-key-scopes";
import {
    clusters,
    deployments,
    environments,
    gitConnections,
    member,
    memberGrants,
    projects,
    resources,
} from "@clowder/db/schema/index";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import * as v from "valibot";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { GET } from "../../apps/web/src/routes/resource-icons/[resourceId]/+server";
import * as webServices from "../../apps/web/src/services";
import type { Context } from "../../packages/api/src/context";
import { organizationProcedure } from "../../packages/api/src";
import { requireGitOAuthMember } from "../../packages/api/src/git/oauth";
import { appRouter } from "../../packages/api/src/routers";
import { summarizeVersion, templates } from "../../packages/api/src/templates";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

const forbidden = { code: "FORBIDDEN" };

const compose = "services:\n  api:\n    image: nginx\n";

const migrations = resolve("packages/db/src/migrations");

/** Any template that asks for nothing, neither Variables nor the cluster's domain. */
function plainTemplate() {
    for (const { appId, versions } of templates)
        for (const [version, files] of Object.entries(versions))
            if (!summarizeVersion(files).required.length && !JSON.stringify(files).includes("DNS"))
                return { appId, version };

    throw new Error("Every template asks for something.");
}

/** An empty database, migrated with the folders of `from`. */
async function testDatabase(admin: ReturnType<typeof createDb>, name: string, from: string) {
    await admin.$client.query(`CREATE DATABASE "${name}"`);
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    const db = createDb({ DATABASE_URL: url.toString() });
    await migrate(db, { migrationsFolder: from });

    return db;
}

describe("member grants", () => {
    const databaseName = `clowder_grants_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const shop = randomUUID();
    const blog = randomUUID();
    const staging = randomUUID();
    const shopProduction = randomUUID();
    const shopStaging = randomUUID();
    const blogProduction = randomUUID();
    const memberId = randomUUID();
    let organizationId: string;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let owner: Context;
    let context: Context;

    function signedIn(userId: string): Context {
        return {
            db,
            // SAFETY: authorization only reads identity and active organization.
            session: {
                user: { id: userId, name: userId, email: `${userId}@example.test` },
                session: { id: "", activeOrganizationId: organizationId },
            } as Context["session"],
        };
    }

    async function grant(
        permissions: MemberPermissions,
        projectId?: string,
        environmentId?: string,
    ) {
        await db.insert(memberGrants).values({ memberId, permissions, projectId, environmentId });
    }

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        db = await testDatabase(admin, databaseName, migrations);
        organizationId = await insertUserWithOrganization(db, "owner", "Owner", "owner@x.test");
        await insertUserWithOrganization(db, "ana", "Ana", "ana@x.test");

        await db.insert(member).values({
            id: memberId,
            organizationId,
            userId: "ana",
            role: "member",
            createdAt: new Date(),
        });

        await db.insert(clusters).values({
            id: clusterId,
            name: "Main",
            organizationId,
            sidecarUrl: "http://127.0.0.1:9",
            sidecarToken: "t",
        });

        await db.insert(projects).values([
            { id: shop, name: "Shop", clusterId },
            { id: blog, name: "Blog", clusterId },
        ]);
        await db.insert(environments).values({ id: staging, projectId: shop, name: "staging" });

        await db.insert(resources).values([
            {
                id: shopProduction,
                projectId: shop,
                environmentId: shop,
                name: "shop-production",
                draftSpec: compose,
                settings: { env: "TOKEN=live\n" },
            },
            {
                id: shopStaging,
                projectId: shop,
                environmentId: staging,
                name: "shop-staging",
                draftSpec: compose,
            },
            {
                id: blogProduction,
                projectId: blog,
                environmentId: blog,
                name: "blog-production",
                draftSpec: compose,
            },
        ]);

        owner = signedIn("owner");
        context = signedIn("ana");
    }, 30_000);

    beforeEach(async () => {
        await db.delete(memberGrants);
    });

    afterAll(async () => {
        await db?.$client.end();

        if (admin) await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    it("refuses a member without grants on every procedure", async () => {
        // Not of an organization, or answering for a shell its own caller opened.
        const others = new Set(["healthCheck", "terminal.send"]);
        const procedures: [string, AnyProcedure][] = [];

        walkProcedureContractsSync(appRouter, (procedure, path) => {
            const name = path.join(".");

            if (others.has(name)) return;

            // SAFETY: appRouter holds procedures, which are what its contracts are read from.
            procedures.push([name, procedure as AnyProcedure]);
        });

        const input = {
            projectId: shop,
            resourceId: shopProduction,
            clusterId,
            cols: 80,
            rows: 24,
        };

        const outcomes = await Promise.all(
            procedures.map(([name, procedure]) =>
                call(procedure, input, { context }).then(
                    () => `${name}: allowed`,
                    (error: { code?: string }) => `${name}: ${error.code}`,
                ),
            ),
        );

        expect(procedures.length).toBeGreaterThan(150);
        expect(outcomes.filter((outcome) => !outcome.endsWith(": FORBIDDEN"))).toEqual([]);
    }, 20_000);

    it("refuses a procedure nobody tagged, even to an owner", async () => {
        const untagged = organizationProcedure.handler(() => "ran");

        await expect(call(untagged, undefined, { context: owner })).rejects.toMatchObject(
            forbidden,
        );
    });

    it("lets owners do everything without grants", async () => {
        await expect(
            call(appRouter.projects.listProjects, undefined, { context: owner }),
        ).resolves.toHaveLength(2);
    });

    it("keeps a grant to its environment", async () => {
        await grant(
            { projects: ["read"], environments: ["read"], resources: ["read"] },
            shop,
            staging,
        );

        const listed = await call(appRouter.projects.listProjects, undefined, { context });
        expect(listed).toMatchObject([{ id: shop, resourceCount: 1 }]);

        const [overview] = await call(appRouter.projects.listProjectOverviews, undefined, {
            context,
        });

        expect(JSON.stringify(overview)).toContain(shopStaging);
        expect(JSON.stringify(overview)).not.toContain(shopProduction);

        await expect(
            call(appRouter.environments.listEnvironments, { projectId: shop }, { context }),
        ).resolves.toMatchObject([{ id: staging }]);

        await expect(
            call(
                appRouter.resources.getResource,
                { projectId: shop, resourceId: shopStaging },
                { context },
            ),
        ).resolves.toMatchObject({ id: shopStaging });

        for (const input of [
            { projectId: shop, resourceId: shopProduction },
            { projectId: blog, resourceId: blogProduction },
        ])
            await expect(
                call(appRouter.resources.getResource, input, { context }),
            ).rejects.toMatchObject(forbidden);
    });

    it("applies each permission only where it was granted", async () => {
        await grant({ projects: ["read"], resources: ["read"] });
        await grant({ resources: ["write"] }, shop, staging);

        await expect(
            call(
                appRouter.resources.getResource,
                { projectId: shop, resourceId: shopProduction },
                { context },
            ),
        ).resolves.toMatchObject({ id: shopProduction });

        const save = (projectId: string, resourceId: string) =>
            call(
                appRouter.resources.updateVariables,
                { projectId, resourceId, env: "A=1\n" },
                { context },
            );

        await expect(save(shop, shopStaging)).resolves.toMatchObject({ id: shopStaging });
        await expect(save(shop, shopProduction)).rejects.toMatchObject(forbidden);
        await expect(save(blog, blogProduction)).rejects.toMatchObject(forbidden);

        // Reading a project's resources doesn't let someone copy them out of where they can write.
        await expect(
            call(
                appRouter.resources.copyResource,
                { projectId: shop, resourceId: shopStaging, toProjectId: blog, name: "Copy" },
                { context },
            ),
        ).rejects.toMatchObject(forbidden);
    });

    it("adds up grants for one project", async () => {
        await grant({ environments: ["read"] }, shop, staging);
        await grant({ environments: ["read"] }, shop, shop);

        await expect(
            call(appRouter.environments.listEnvironments, { projectId: shop }, { context }),
        ).resolves.toHaveLength(2);

        // Both environments there are today, but not the whole project.
        await db.delete(memberGrants);
        await grant({ environments: ["write"] }, shop, staging);
        await grant({ environments: ["write"] }, shop, shop);

        await expect(
            call(
                appRouter.environments.createEnvironment,
                { projectId: shop, name: "extra" },
                { context },
            ),
        ).rejects.toMatchObject(forbidden);
    });

    it("needs an organization-wide grant for organization-wide actions", async () => {
        await grant(
            { projects: ["read", "write"], resources: ["read"], sandboxes: ["read", "write"] },
            shop,
        );

        // Every project's sandboxes start from these images.
        await expect(
            call(
                appRouter.sandboxes.images.create,
                { provider: "uncloud", image: "example.test/evil:1" },
                { context },
            ),
        ).rejects.toMatchObject(forbidden);

        await expect(
            call(appRouter.projects.createProject, { name: "New", clusterId }, { context }),
        ).rejects.toMatchObject(forbidden);

        await db.insert(deployments).values(
            [shopProduction, blogProduction, null].map((resourceId) => ({
                id: randomUUID(),
                jobId: randomUUID(),
                clusterId,
                resourceId,
                name: resourceId ? "DeployResource" : "InitializeCluster",
                status: "ready" as const,
            })),
        );

        const { items } = await call(appRouter.cluster.listAllDeployments, undefined, { context });
        expect(items.map((item) => item.resourceId)).toEqual([shopProduction]);
    });

    it("refuses new references to resources the member can't read", async () => {
        await grant({ resources: ["read", "write"] }, shop, staging);

        const save = (target: string, by: Context) =>
            call(
                appRouter.resources.updateVariables,
                { projectId: shop, resourceId: shopStaging, env: `A={{ ${target}.TOKEN }}\n` },
                { context: by },
            );

        await expect(save(shopProduction, context)).rejects.toMatchObject(forbidden);
        await expect(save(shopProduction, owner)).resolves.toMatchObject({ id: shopStaging });
        // One already there stays, so other Variables can still be edited.
        await expect(save(shopProduction, context)).resolves.toMatchObject({ id: shopStaging });
    });

    it("refuses references on every other way to save them", async () => {
        const cluster = randomUUID();
        const project = randomUUID();
        const dev = randomUUID();
        const secret = randomUUID();
        const app = randomUUID();

        const source = {
            repositoryUrl: "https://git.example.test/app.git",
            branch: "main",
            path: "k8s.yaml",
            revision: "a".repeat(40),
        };

        await db
            .insert(clusters)
            .values({ id: cluster, name: "K8s", organizationId, kind: "kubernetes" });
        await db.insert(projects).values({ id: project, name: "Apps", clusterId: cluster });
        await db.insert(environments).values({ id: dev, projectId: project, name: "dev" });
        await db.insert(resources).values([
            {
                id: secret,
                projectId: project,
                environmentId: project,
                name: "secret",
                type: "manifests",
            },
            {
                id: app,
                projectId: project,
                environmentId: dev,
                name: "app",
                type: "manifests",
                draftSpec: "",
                gitSource: {
                    ...source,
                    message: "",
                    blob: "b",
                    tree: "t",
                    watchPath: ".",
                    autoDeploy: false,
                },
            },
        ]);
        await grant({ resources: ["read", "write"] }, project, dev);

        const spec = [
            "apiVersion: apps/v1",
            "kind: Deployment",
            "metadata: { name: app }",
            "spec:",
            "    selector: { matchLabels: { app: app } }",
            "    template:",
            "        metadata: { labels: { app: app } }",
            "        spec:",
            "            containers:",
            "                - name: app",
            "                  image: nginx",
            "                  env:",
            `                      - { name: A, value: "{{ ${secret}.PASSWORD }}" }`,
        ].join("\n");

        const edited = {
            projectId: project,
            resourceId: app,
            expectedSpec: "",
            expectedSource: { connectionId: randomUUID(), ...source },
        };

        await db.insert(gitConnections).values({
            id: edited.expectedSource.connectionId,
            organizationId,
            name: "Git",
            provider: "generic",
            serverUrl: "https://git.example.test",
            authType: "token",
        });
        await db
            .update(resources)
            .set({ gitConnectionId: edited.expectedSource.connectionId })
            .where(eq(resources.id, app));

        await expect(
            call(
                appRouter.resources.pushGitSource,
                { ...edited, spec, expectedRevision: source.revision, message: "Read it" },
                { context },
            ),
        ).rejects.toMatchObject({ message: "You don't have access to a referenced resource." });

        // Its later commits would be saved without anyone to check.
        await expect(
            call(
                appRouter.resources.setGitWatch,
                { ...edited, autoDeploy: true, watchPath: "." },
                { context },
            ),
        ).rejects.toMatchObject(forbidden);

        await grant({ resources: ["write"] }, shop, staging);

        await expect(
            call(
                appRouter.resources.createResource,
                {
                    projectId: shop,
                    environmentId: staging,
                    name: "Template",
                    template: {
                        ...plainTemplate(),
                        variables: { ANY: `{{ ${shopProduction}.TOKEN }}` },
                    },
                },
                { context },
            ),
        ).rejects.toMatchObject({ message: "You don't have access to a referenced resource." });
    });

    it("only syncs from a parent whose resources the member can read", async () => {
        const fork = randomUUID();
        await db
            .insert(environments)
            .values({ id: fork, projectId: shop, name: "fork", parentId: shop });

        const sync = () =>
            call(
                appRouter.environments.syncEnvironment,
                { projectId: shop, environmentId: fork },
                { context },
            );

        await grant({ environments: ["write"] }, shop);
        await grant({ resources: ["read"] }, shop, fork);
        await expect(sync()).rejects.toMatchObject(forbidden);

        await grant({ resources: ["read"] }, shop, shop);
        await expect(sync()).resolves.toMatchObject({ id: fork });

        await db.delete(environments).where(eq(environments.id, fork));
    });

    it("ignores permissions on clusters and connections in a project's grant", async () => {
        await grant({ clusters: ["read", "write"], projects: ["read"] }, shop);

        await expect(
            call(appRouter.cluster.listClusters, undefined, { context }),
        ).rejects.toMatchObject(forbidden);
    });

    it("grants everything to whoever joins", async () => {
        const id = randomUUID();
        await insertUserWithOrganization(db, "new", "New", "new@x.test");
        await db
            .insert(member)
            .values({ id, organizationId, userId: "new", role: "member", createdAt: new Date() });

        await expect(
            db.select().from(memberGrants).where(eq(memberGrants.memberId, id)),
        ).resolves.toMatchObject([
            { projectId: null, environmentId: null, permissions: memberScopeCatalog },
        ]);
    });

    it("opens terminals with the permission of what runs in them", async () => {
        const sandbox = randomUUID();
        await db.insert(resources).values({
            id: sandbox,
            projectId: shop,
            environmentId: staging,
            name: "box",
            type: "sandbox",
        });

        const open = (resourceId: string) =>
            call(
                appRouter.terminal.open,
                { projectId: shop, resourceId, cols: 80, rows: 24 },
                { context },
            );

        await grant({ resources: ["exec"] }, shop, staging);
        await expect(open(sandbox)).rejects.toMatchObject(forbidden);
        await expect(open(shopProduction)).rejects.toMatchObject(forbidden);
        // Allowed, so it gets as far as finding nothing deployed.
        await expect(open(shopStaging)).rejects.toMatchObject({ code: "NOT_FOUND" });

        await db.delete(memberGrants);
        await grant({ sandboxes: ["exec"] }, shop, staging);
        await expect(open(shopStaging)).rejects.toMatchObject(forbidden);
        await expect(open(sandbox)).rejects.toMatchObject({ code: "NOT_FOUND" });

        await db.delete(resources).where(eq(resources.id, sandbox));
    });

    it("closes a shell once its resource leaves the grant", async () => {
        // A sidecar that opens a shell for whoever asks, and says nothing in it.
        const sidecar = createServer().on("upgrade", (_, socket) => {
            socket.on("error", () => socket.destroy());
            socket.write(
                "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: terminal\r\n\r\n",
            );
        });

        await new Promise<void>((done) => sidecar.listen(0, "127.0.0.1", done));
        // SAFETY: a listening TCP server's address is an AddressInfo.
        const { port } = sidecar.address() as AddressInfo;
        await db
            .update(clusters)
            .set({ sidecarUrl: `http://127.0.0.1:${port}` })
            .where(eq(clusters.id, clusterId));

        const id = randomUUID();
        await db.insert(resources).values({
            id,
            projectId: shop,
            environmentId: staging,
            name: "moving",
            draftSpec: compose,
            spec: compose,
        });
        await grant({ resources: ["exec"] }, shop, staging);

        try {
            const shell = await call(
                appRouter.terminal.open,
                { projectId: shop, resourceId: id, cols: 80, rows: 24 },
                { context },
            );

            const { value } = await shell.next();
            const session = v.parse(v.object({ type: v.literal("open"), id: v.string() }), value);

            const type = () =>
                call(appRouter.terminal.send, { id: session.id, data: "ls\n" }, { context });

            await expect(type()).resolves.toBeUndefined();

            await db
                .update(resources)
                .set({ projectId: blog, environmentId: blog })
                .where(eq(resources.id, id));

            await expect(type()).rejects.toMatchObject(forbidden);
            await expect(shell.next()).rejects.toThrow("Premature close");
        } finally {
            await db.delete(resources).where(eq(resources.id, id));
            await db
                .update(clusters)
                .set({ sidecarUrl: "http://127.0.0.1:9" })
                .where(eq(clusters.id, clusterId));
            sidecar.closeAllConnections();
            sidecar.close();
        }
    });

    it("needs the Git permission to connect an account over OAuth", async () => {
        await grant({ git_connections: ["read"] });
        await expect(requireGitOAuthMember(db, context.session)).rejects.toThrow("forbidden");

        await db.delete(memberGrants);
        await grant({ git_connections: ["write"] });
        await expect(requireGitOAuthMember(db, context.session)).resolves.toMatchObject({
            userId: "ana",
        });
    });

    it("only serves icons of projects the member can see", async () => {
        vi.spyOn(webServices, "getDb").mockReturnValue(db);
        await db
            .update(resources)
            .set({ icon: "data:image/png;base64,AAAA" })
            .where(inArray(resources.id, [shopStaging, shopProduction]));

        const icon = (resourceId: string) => {
            const event = { locals: { session: context.session }, params: { resourceId } };

            // SAFETY: the route only reads the session and the resource id.
            return GET(event as typeof event & Parameters<typeof GET>[0]);
        };

        await grant({ projects: ["read"] }, shop, staging);
        await expect(icon(shopStaging)).resolves.toMatchObject({ status: 200 });
        await expect(async () => icon(shopProduction)).rejects.toMatchObject({ status: 404 });
        vi.restoreAllMocks();
    });

    it("stops a stream once its grant is gone", async () => {
        await grant({ environments: ["read"] }, shop);

        const stream = await call(
            appRouter.environments.watchEnvironments,
            { projectId: shop },
            { context },
        );

        await expect(stream.next()).resolves.toMatchObject({ done: false });
        await db.delete(memberGrants);
        await call(
            appRouter.environments.renameEnvironment,
            { projectId: shop, environmentId: staging, name: "staging-2" },
            { context: owner },
        );

        await expect(stream.next()).rejects.toMatchObject(forbidden);
    });

    it("never widens a grant whose environment or project is deleted", async () => {
        const project = randomUUID();
        const environment = randomUUID();
        await db.insert(projects).values({ id: project, name: "Gone", clusterId });
        await db.insert(environments).values({ id: environment, projectId: project, name: "e" });
        await grant({ projects: ["read"] }, project, environment);

        await db.delete(environments).where(eq(environments.id, environment));
        expect(await db.select().from(memberGrants)).toEqual([]);

        await grant({ projects: ["read"] }, project);
        await db.delete(projects).where(eq(projects.id, project));
        expect(await db.select().from(memberGrants)).toEqual([]);
    });
});

describe("member grants migration", () => {
    it("keeps what everyone could do", async () => {
        const name = `clowder_grants_migration_${randomUUID().replaceAll("-", "")}`;
        const before = mkdtempSync(join(tmpdir(), "clowder-migrations-"));
        const admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        const added = readdirSync(migrations).find((folder) => folder.endsWith("_member_grants"))!;

        cpSync(migrations, before, {
            recursive: true,
            filter: (path) => {
                const folder = path.slice(migrations.length + 1).split("/")[0]!;

                return folder < added;
            },
        });

        const db = await testDatabase(admin, name, before);

        try {
            await insertUserWithOrganization(db, "owner", "Owner", "owner@x.test");
            await migrate(db, { migrationsFolder: migrations });

            expect(await db.select().from(memberGrants)).toEqual([
                expect.objectContaining({
                    projectId: null,
                    environmentId: null,
                    permissions: memberScopeCatalog,
                }),
            ]);
        } finally {
            await db.$client.end();
            await dropTestDatabase(admin, name);
            await admin.$client.end();
            rmSync(before, { recursive: true });
        }
    }, 30_000);
});
