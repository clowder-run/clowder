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
    deploymentLogs,
    environments,
    gitConnections,
    member,
    memberGrants,
    projects,
    resolvedProblems,
    resourceDeploymentInputs,
    resourceGroups,
    resources,
} from "@clowder/db/schema/index";
import { resourceEnv } from "@clowder/uncloud/compose";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import * as v from "valibot";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { GET } from "../../apps/web/src/routes/resource-icons/[resourceId]/+server";
import * as webServices from "../../apps/web/src/services";
import type { Context } from "../../packages/api/src/context";
import { organizationProcedure } from "../../packages/api/src";
import { requireGitOAuthMember } from "../../packages/api/src/git/oauth";
import { deployedGitSource } from "../../packages/api/src/resources/deployment";
import { publicRouter } from "../../packages/api/src/public-api";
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

/** Every procedure of the app's router, by its path. */
function procedures() {
    const found: [string, AnyProcedure][] = [];

    walkProcedureContractsSync(appRouter, (procedure, path) => {
        // SAFETY: appRouter holds procedures, which are what its contracts are read from.
        found.push([path.join("."), procedure as AnyProcedure]);
    });

    return found;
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
        vi.stubEnv("APP_SECRET", "member-grants-test-secret-at-least-32-bytes");
        await db.delete(memberGrants);
    });

    afterAll(async () => {
        await db?.$client.end();

        if (admin) await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    it("deletes a project's or environment's volumes only with permission to delete volumes", async () => {
        const projectId = randomUUID();
        const environmentId = randomUUID();

        await db.insert(projects).values({ id: projectId, name: "Old", clusterId });
        await db.insert(environments).values({ id: environmentId, projectId, name: "qa" });
        // Volumes are the organization's, so a project's grant can't cover them.
        await grant(
            { projects: ["write"], environments: ["write"], volumes: ["write"] },
            projectId,
        );

        const deleteEnvironment = (as: Context) =>
            call(
                appRouter.environments.deleteEnvironment,
                { projectId, environmentId, deleteVolumes: true },
                { context: as },
            );

        const deleteProject = (as: Context) =>
            call(
                appRouter.projects.deleteProject,
                { projectId, deleteVolumes: true },
                { context: as },
            );

        await expect(deleteEnvironment(context)).rejects.toMatchObject(forbidden);
        await expect(deleteProject(context)).rejects.toMatchObject(forbidden);

        await grant({ volumes: ["write"] });
        await expect(deleteEnvironment(context)).resolves.toEqual({ id: environmentId });

        // API keys made before this rule keep deleting projects.
        const apiKey: Context = {
            db,
            session: null,
            apiKey: {
                id: "key",
                name: "ci",
                organizationId,
                permissions: { projects: ["write"] },
                targets: { scope: "all" },
            },
        };

        await expect(deleteProject(apiKey)).resolves.toEqual({ id: projectId });
    });

    it("refuses a member without grants on every procedure", async () => {
        // Not of an organization, or answering for a shell its own caller opened.
        const others = new Set(["healthCheck", "terminal.send"]);
        const checked = procedures().filter(([name]) => !others.has(name));

        const input = {
            projectId: shop,
            resourceId: shopProduction,
            clusterId,
            cols: 80,
            rows: 24,
        };

        const outcomes = await Promise.all(
            checked.map(([name, procedure]) =>
                call(procedure, input, { context }).then(
                    () => `${name}: allowed`,
                    (error: { code?: string }) => `${name}: ${error.code}`,
                ),
            ),
        );

        expect(checked.length).toBeGreaterThan(150);
        expect(outcomes.filter((outcome) => !outcome.endsWith(": FORBIDDEN"))).toEqual([]);
    }, 20_000);

    it("shows no value to a member who may do everything but see them", async () => {
        const hidden = randomUUID();
        const deployment = randomUUID();
        const env = "PASSWORD=hunter2\n";

        const spec = [
            "x-secret: &secret hunter2",
            "services:",
            "  aliased: { image: *secret, environment: { A: *secret } }",
            "  api:",
            "    image: nginx:${PASSWORD}",
            "    x-ports: ['${PASSWORD}.example.test:80/https']",
            "    environment:",
            "      INLINE: hunter2",
            "configs:",
            "  app: { content: hunter2 }",
            "",
        ].join("\n");

        // Docker's inspection, as the sidecar passes it on.
        const container = {
            machineId: "m",
            machineName: "m",
            container: {
                Id: "c",
                Created: new Date(500).toISOString(),
                Name: "/api",
                Config: { Image: "nginx:hunter2", Env: ["PASSWORD=hunter2"], Cmd: ["hunter2"] },
                State: { Status: "running", Error: "exec: hunter2: not found" },
                ServiceSpec: { Container: { Env: { PASSWORD: "hunter2" } } },
            },
        };

        const service = { id: "api", name: "api", mode: "replicated", containers: [container] };

        const sidecar = createServer((request, response) => {
            response.setHeader("Content-Type", "application/json");

            if (request.url === "/api/v1/caddy")
                response.end(
                    JSON.stringify({
                        deployed: true,
                        image: "caddy:hunter2",
                        caddyfile: "",
                        upstreams: [],
                    }),
                );
            else if (request.url === "/api/v1/caddy/configs")
                response.end(
                    JSON.stringify({
                        items: [{ machineName: "m", lastReconciliationError: "bad hunter2" }],
                    }),
                );
            else if (request.url === "/api/v1/services")
                response.end(JSON.stringify({ items: [service] }));
            else if (request.url === "/api/v1/images")
                response.end(
                    JSON.stringify({
                        items: [{ images: [{ RepoTags: ["nginx:hunter2"], Size: 1 }] }],
                    }),
                );
            else if (request.url?.startsWith("/api/v1/services/"))
                response.end(JSON.stringify(service));
            else response.writeHead(404).end(JSON.stringify({ error: "Not found." }));
        });

        await new Promise<void>((done) => sidecar.listen(0, "127.0.0.1", done));
        // SAFETY: a listening TCP server's address is an AddressInfo.
        const { port } = sidecar.address() as AddressInfo;
        await db
            .update(clusters)
            .set({ sidecarUrl: `http://127.0.0.1:${port}` })
            .where(eq(clusters.id, clusterId));

        await db.insert(resources).values({
            id: hidden,
            projectId: shop,
            environmentId: shop,
            name: "hidden",
            draftSpec: spec,
            spec,
            settings: { env },
        });
        await db
            .update(clusters)
            .set({ caddyResourceId: hidden })
            .where(eq(clusters.id, clusterId));
        await db.insert(deployments).values({
            id: deployment,
            jobId: randomUUID(),
            clusterId,
            resourceId: hidden,
            name: "DeployResource",
            status: "ready",
            createdAt: new Date(0),
            finishedAt: new Date(1000),
            spec,
            buildSpec:
                "services: {}\nx-builder: { name: b, configs: { c: { content: hunter2 } } }\n",
            error: "hunter2.example.test didn't answer",
            metadata: {
                source: "docker",
                trigger: "manual",
                images: { api: "nginx:hunter2" },
                urls: ["https://hunter2.example.test"],
            },
        });
        await db
            .insert(deploymentLogs)
            .values({ deploymentId: deployment, text: "Pulling nginx:hunter2" });
        await db
            .insert(resourceDeploymentInputs)
            .values({ deploymentId: deployment, env, prefix: "", configFiles: {} });

        const { resources: actions, buckets: _, ...rest } = memberScopeCatalog;
        await grant({ ...rest, resources: actions.filter((action) => action !== "secrets") });

        const input = {
            projectId: shop,
            environmentId: shop,
            resourceId: hidden,
            deploymentId: deployment,
            clusterId,
        };

        const answers: [string, string][] = [];

        const reads = /^(get|list|describe|test|webhook|compose$)/u;

        for (const [name, procedure] of procedures()) {
            if (!reads.test(name.split(".").at(-1)!)) continue;

            // Failing is fine here: only what comes back matters.
            const answer = await call(procedure, input, { context }).catch(() => null);

            answers.push([name, JSON.stringify(answer) ?? ""]);
        }

        const stream = await call(
            appRouter.cluster.streamDeployment,
            { deploymentId: deployment },
            { context },
        );

        answers.push(["cluster.streamDeployment", JSON.stringify(await stream.next())]);
        await stream.return(undefined);

        const publicly = await call(
            publicRouter.resources.get,
            { resourceId: hidden },
            {
                context: {
                    db,
                    session: null,
                    apiKey: {
                        id: "key",
                        name: null,
                        organizationId,
                        permissions: { projects: ["read"], resources: ["read"] },
                    },
                },
            },
        );

        answers.push(["public resources.get", JSON.stringify(publicly)]);

        const deployed = await call(
            publicRouter.deployments.get,
            { deploymentId: deployment },
            {
                context: {
                    db,
                    session: null,
                    apiKey: {
                        id: "key",
                        name: null,
                        organizationId,
                        permissions: { resources: ["read"] },
                    },
                },
            },
        );

        answers.push(["public deployments.get", JSON.stringify(deployed)]);

        expect(answers.filter(([, answer]) => answer.includes("hunter2"))).toEqual([]);

        // The ones that hold values did answer.
        for (const name of [
            "resources.getResource",
            "resources.getPendingChanges",
            "resources.getFormattedCompose",
            "cluster.getCaddy",
            "cluster.getDeployment",
            "cluster.listAllDeployments",
            "cluster.listDeployments",
            "cluster.streamDeployment",
            "resources.getProjectGraph",
            "public resources.get",
            "public deployments.get",
        ])
            expect(new Map(answers).get(name), name).toContain("(hidden)");

        for (const name of ["resources.getContainers", "resources.getProjectContainers"])
            expect(new Map(answers).get(name), name).toContain("running");

        // Someone who reads this environment's values sees its containers whole, though not through
        // a draft elsewhere that names the same service.
        const containers = async (environmentId: string, resourceId: string) => {
            const target = { clusterId, projectId: shop, environmentId, resourceId };

            return JSON.stringify([
                await call(appRouter.resources.getContainers, target, { context }),
                (await call(appRouter.resources.getProjectContainers, target, { context }))[
                    resourceId
                ],
            ]);
        };

        const guess = randomUUID();
        await db.insert(resources).values({
            id: guess,
            projectId: shop,
            environmentId: staging,
            name: "guess",
            draftSpec: compose,
            settings: { prefixNames: false },
        });

        await db.delete(memberGrants);
        await grant({ resources: ["read", "secrets"] }, shop, staging);
        const guessed = await containers(staging, guess);
        expect(guessed).toContain("running");
        expect(guessed).not.toContain("hunter2");

        await db.delete(memberGrants);
        await grant({ resources: ["read", "secrets"] }, shop, shop);
        expect(await containers(shop, hidden)).toContain("hunter2");

        // The builder is another resource.
        const built = await call(
            appRouter.cluster.getDeployment,
            { deploymentId: deployment },
            { context },
        );

        expect(built.spec).toContain("hunter2");
        expect(built.buildSpec).toContain("x-builder");
        expect(built.buildSpec).not.toContain("hunter2");

        // Without a prefix, whose container it is depends on when it was created.
        const failed = Date.now() - 60_000;
        const claim = randomUUID();
        await db.insert(deployments).values({
            id: claim,
            jobId: randomUUID(),
            clusterId,
            resourceId: guess,
            name: "DeployResource",
            status: "failed",
            spec: compose,
            createdAt: new Date(failed),
            finishedAt: new Date(failed + 10_000),
        });
        await db
            .insert(resourceDeploymentInputs)
            .values({ deploymentId: claim, env: "", prefix: "", configFiles: {} });
        expect(await containers(shop, hidden)).toContain("hunter2");

        // Created by the other's attempt, then by nobody known, as once that attempt is deleted.
        for (const created of [failed + 5000, failed + 20_000]) {
            container.container.Created = new Date(created).toISOString();
            const seen = await containers(shop, hidden);
            expect(seen).toContain("running");
            expect(seen).not.toContain("hunter2");
        }

        container.container.Created = new Date(failed + 5000).toISOString();
        await grant({ resources: ["read", "secrets"] }, shop, staging);
        expect(await containers(shop, hidden)).toContain("hunter2");
        await db.delete(deployments).where(eq(deployments.id, claim));

        // A prefix is one resource's own, so any deployment of it will do, but a draft won't.
        await db.update(resources).set({ settings: null }).where(eq(resources.id, guess));
        expect(await containers(staging, guess)).not.toContain("hunter2");
        await db.insert(deployments).values({
            id: claim,
            jobId: randomUUID(),
            clusterId,
            resourceId: guess,
            name: "DeployResource",
            status: "running",
            spec: compose,
        });
        expect(await containers(staging, guess)).toContain("hunter2");

        await db.delete(resources).where(eq(resources.id, guess));
        await db.delete(memberGrants);
        await grant({ ...rest, resources: actions.filter((action) => action !== "secrets") });

        const stored = async () => {
            const [row] = await db.select().from(resources).where(eq(resources.id, hidden));

            return row!.settings;
        };

        const shown = async () => {
            const row = await call(
                appRouter.resources.getResource,
                { projectId: shop, resourceId: hidden },
                { context },
            );

            // SAFETY: a Compose resource's settings hold its Variables.
            return { env: (row.settings as { env: string }).env, draftSpec: row.draftSpec };
        };

        const save = (values: { env: string; expectedEnv?: string }, by = context) =>
            call(
                appRouter.resources.updateVariables,
                { projectId: shop, resourceId: hidden, ...values },
                { context: by },
            );

        // Adding one keeps the ones they can't see.
        const before = await shown();
        await save({ env: `${before.env}NEW=1\n`, expectedEnv: before.env });
        expect(await stored()).toMatchObject({ env: "PASSWORD=hunter2\nNEW=1\n" });

        // Whether a guess at the real text is right isn't told.
        await expect(
            save({ env: before.env, expectedEnv: "PASSWORD=hunter2\nNEW=1\n" }),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        // Someone else's change to a hidden value is noticed, though it looks the same.
        const opened = await shown();
        await save({ env: "PASSWORD=rotated\nNEW=1\n" }, owner);
        await expect(save({ env: "NEW=2\n", expectedEnv: opened.env })).rejects.toMatchObject({
            code: "CONFLICT",
        });
        await db
            .update(resources)
            .set({ draftSpec: spec.replace("INLINE: hunter2", "INLINE: hunter3") })
            .where(eq(resources.id, hidden));
        await expect(
            call(
                appRouter.resources.updateComposeSpec,
                {
                    projectId: shop,
                    resourceId: hidden,
                    spec: "services: { api: { image: nginx } }\n",
                    expectedSpec: opened.draftSpec,
                    expectedSource: null,
                },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        // Saving Variables doesn't make the draft they had open stale.
        const { draftSpec } = await shown();
        await save({ env: "PASSWORD=(hidden)\nNEW=3\n" });
        await expect(shown()).resolves.toMatchObject({ draftSpec });

        // Without the version they started from, what they left alone still keeps its value.
        await save({ env: "PASSWORD=(hidden)\n" });
        expect(await stored()).toMatchObject({ env: "PASSWORD=rotated\n" });
        await expect(save({ env: "OTHER=(hidden)\n" })).rejects.toMatchObject(forbidden);
        await save({ env: "PASSWORD=hunter2\n" }, owner);

        // Edits return the resource too.
        const edited = await call(
            appRouter.resources.updateDetails,
            { projectId: shop, resourceId: hidden, name: "renamed" },
            { context },
        );

        expect(edited).toMatchObject({
            name: "renamed",
            settings: { env: expect.stringContaining("PASSWORD=(hidden)\n") },
        });
        expect(JSON.stringify(edited)).not.toContain("hunter2");

        await db.delete(resources).where(eq(resources.id, hidden));
        await db
            .update(clusters)
            .set({ sidecarUrl: "http://127.0.0.1:9" })
            .where(eq(clusters.id, clusterId));
        sidecar.closeAllConnections();
        sidecar.close();
    }, 30_000);

    it("follows a resource that moved when showing its deployments", async () => {
        const id = randomUUID();
        await db.insert(deployments).values({
            id,
            jobId: randomUUID(),
            clusterId,
            resourceId: shopStaging,
            name: "DeployResource",
            status: "ready",
            spec: compose,
        });
        await db.insert(deploymentLogs).values({ deploymentId: id, text: "hunter2" });
        await grant({ resources: ["read"] });
        await grant({ resources: ["secrets"] }, shop, staging);

        const read = async () =>
            JSON.stringify(
                await call(appRouter.cluster.getDeployment, { deploymentId: id }, { context }),
            );

        expect(await read()).toContain("hunter2");
        await db
            .update(resources)
            .set({ environmentId: shop })
            .where(eq(resources.id, shopStaging));

        try {
            expect(await read()).not.toContain("hunter2");
        } finally {
            await db
                .update(resources)
                .set({ environmentId: staging })
                .where(eq(resources.id, shopStaging));
            await db.delete(deployments).where(eq(deployments.id, id));
        }
    });

    it("doesn't quote a malformed draft to a member who can't see its values", async () => {
        const id = randomUUID();
        await db.insert(resources).values({
            id,
            projectId: shop,
            environmentId: shop,
            name: "malformed",
            type: "manifests",
            draftSpec: "kind: Secret\nstringData:\n  a: 'hunter2\n",
        });
        await grant({ resources: ["read", "deploy"] });

        const deploy = (by: Context) =>
            call(appRouter.resources.deploy, { projectId: shop, resourceId: id }, { context: by });

        await expect(deploy(owner)).rejects.toThrow("hunter2");

        const refused = await deploy(context).catch((error) => error);

        expect(refused).toMatchObject({ code: "BAD_REQUEST" });
        expect(refused.message).toContain("Secrets permission");
        expect(JSON.stringify(refused)).not.toContain("hunter2");
        await db.delete(resources).where(eq(resources.id, id));
    });

    it("saves a commented file without losing what the member can't see", async () => {
        await grant({ resources: ["read", "write"] });
        await db
            .update(resources)
            .set({ draftSpec: `# was hunter2\n${compose}` })
            .where(eq(resources.id, shopStaging));

        const target = { projectId: shop, resourceId: shopStaging };
        const { draftSpec } = await call(appRouter.resources.getResource, target, { context });
        expect(draftSpec).not.toContain("hunter2");

        const saved = await call(
            appRouter.resources.updateComposeSpec,
            {
                ...target,
                spec: draftSpec!.replace("nginx", "caddy"),
                expectedSpec: draftSpec,
                expectedSource: null,
            },
            { context },
        );

        expect(saved.draftSpec).not.toContain("hunter2");
        const [row] = await db.select().from(resources).where(eq(resources.id, shopStaging));
        expect(row?.draftSpec).toBe(`# was hunter2\n${compose.replace("nginx", "caddy")}`);

        // A comment that names a variable keeps it inline, in the check before saving too.
        await db
            .update(resources)
            .set({ draftSpec: `# uses $TARGET\n${compose}`, settings: { env: "" } })
            .where(eq(resources.id, shopStaging));

        const keyed: Context = {
            db,
            session: null,
            apiKey: {
                id: "key",
                name: null,
                organizationId,
                permissions: { projects: ["read"], resources: ["read", "write"] },
            },
        };

        const { spec } = await call(
            publicRouter.resources.get,
            { resourceId: shopStaging },
            { context: keyed },
        );

        await call(
            publicRouter.resources.update,
            {
                resourceId: shopStaging,
                spec: `${spec}    environment:\n      TARGET: foo\n`,
                variables: { NEW: "1" },
            },
            { context: keyed },
        );
        const [patched] = await db.select().from(resources).where(eq(resources.id, shopStaging));
        expect(patched?.draftSpec).toContain("# uses $TARGET");
        expect(patched?.settings).toMatchObject({ env: "NEW=1\n" });

        // Detaching Git with the file as it was shown changes nothing else.
        const inline = `${compose}    environment:\n      A: hunter2\n`;
        await db
            .update(resources)
            .set({
                draftSpec: inline,
                gitSource: {
                    repositoryUrl: "https://git.example.test/app.git",
                    branch: "main",
                    path: "compose.yaml",
                    revision: "a".repeat(40),
                    message: "",
                    blob: "",
                    tree: "t",
                    watchPath: ".",
                    autoDeploy: false,
                },
            })
            .where(eq(resources.id, shopStaging));

        const seen = await call(
            publicRouter.resources.get,
            { resourceId: shopStaging },
            { context: keyed },
        );

        await call(
            publicRouter.resources.update,
            { resourceId: shopStaging, spec: seen.spec!, git: null },
            { context: keyed },
        );
        const [detached] = await db.select().from(resources).where(eq(resources.id, shopStaging));
        expect(detached).toMatchObject({ draftSpec: inline, gitSource: null });
        await db
            .update(resources)
            .set({ draftSpec: compose, settings: null })
            .where(eq(resources.id, shopStaging));
    });

    it("refuses placeholders in a file, whatever is stored", async () => {
        await grant({ projects: ["read"], resources: ["read", "write"] });
        const spec = "services: { api: { image: nginx, environment: { A: (hidden) } } }\n";
        const refused = { code: "FORBIDDEN", message: expect.stringContaining("hidden") };

        const save = (by: Context, text = spec) =>
            call(
                appRouter.resources.updateComposeSpec,
                {
                    projectId: shop,
                    resourceId: shopStaging,
                    spec: text,
                    expectedSpec: compose,
                    expectedSource: null,
                },
                { context: by },
            );

        await db
            .update(resources)
            .set({ draftSpec: compose, settings: { env: "A=1\n" } })
            .where(eq(resources.id, shopStaging));

        await expect(save(context)).rejects.toMatchObject(refused);
        // Nobody could tell its values from the rest, so its author couldn't fix it.
        await expect(save(context, "services: [broken")).rejects.toMatchObject({
            code: "BAD_REQUEST",
        });
        await expect(
            call(
                appRouter.resources.createResource,
                { projectId: shop, name: "new", compose: spec },
                { context },
            ),
        ).rejects.toMatchObject(refused);

        const keyed: Context = {
            db,
            session: null,
            apiKey: {
                id: "key",
                name: null,
                organizationId,
                permissions: { projects: ["read"], resources: ["read", "write"] },
            },
        };

        await expect(
            call(
                publicRouter.resources.update,
                { resourceId: shopStaging, spec },
                { context: keyed },
            ),
        ).rejects.toMatchObject(refused);

        for (const values of [{ spec }, { spec: compose, variables: { A: "(hidden)" } }])
            await expect(
                call(
                    publicRouter.resources.create,
                    { projectId: shop, name: "new", ...values },
                    { context: keyed },
                ),
            ).rejects.toMatchObject(refused);
    });

    it("refuses a procedure nobody tagged, even to an owner", async () => {
        const untagged = organizationProcedure.handler(() => "ran");

        await expect(call(untagged, undefined, { context: owner })).rejects.toMatchObject(
            forbidden,
        );
    });

    it("lists failed resources only in the environments a grant covers", async () => {
        const failed = [shopStaging, shopProduction].map((resourceId) => ({
            id: randomUUID(),
            clusterId,
            resourceId,
            name: "DeployResource",
            status: "failed",
            jobId: randomUUID(),
        }));

        await db.insert(deployments).values(failed);
        await grant({ projects: ["read"] }, shop, staging);

        const list = (by: Context) =>
            call(appRouter.projects.listFailedResources, undefined, { context: by });

        await expect(list(context)).resolves.toMatchObject([{ id: shopStaging, projectId: shop }]);
        await expect(list(owner)).resolves.toHaveLength(2);

        await expect(list(context)).resolves.toMatchObject([{ environmentId: staging }]);

        await db
            .update(deployments)
            .set({ name: "ProvisionSandbox" })
            .where(eq(deployments.id, failed[0]!.id));
        await expect(list(context)).resolves.toMatchObject([{ job: "ProvisionSandbox" }]);

        const at = "2026-01-01T00:00:00.000Z";

        const loop = (resourceId: string) => ({
            resourceId,
            since: at,
            calmSince: null,
            goneSince: null,
        });

        await db.update(clusters).set({
            crashLoops: {
                restarts: {},
                looping: { a: loop(shopStaging), b: loop(shopProduction) },
                changed: {},
            },
        });

        const crashing = (by: Context) =>
            call(appRouter.projects.listCrashingResources, undefined, { context: by });

        // It links to the logs, which take the same permission.
        await expect(crashing(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await db.delete(memberGrants);
        await grant({ projects: ["read"], resources: ["read"] }, shop, staging);
        await expect(crashing(context)).resolves.toEqual([
            expect.objectContaining({ id: shopStaging, since: new Date(at) }),
        ]);
        await expect(crashing(owner)).resolves.toHaveLength(2);
        await db.update(clusters).set({ crashLoops: null });

        // Only the latest deployment counts.
        const retried = randomUUID();

        await db.insert(deployments).values({
            ...failed[0]!,
            id: retried,
            jobId: retried,
            status: "ready",
            createdAt: new Date(Date.now() + 1000),
        });
        await expect(list(context)).resolves.toEqual([]);

        await db
            .delete(deployments)
            .where(inArray(deployments.id, [retried, ...failed.map(({ id }) => id)]));
    });

    it("says why a deployment failed, and offers a retry only when it ships the same", async () => {
        const id = randomUUID();
        const spec = "services:\n  web:\n    image: nginx\n";
        const [before] = await db.select().from(resources).where(eq(resources.id, shopStaging));

        await db.update(resources).set({ draftSpec: spec }).where(eq(resources.id, shopStaging));
        await db.insert(deployments).values({
            id,
            jobId: id,
            clusterId,
            resourceId: shopStaging,
            name: "DeployResource",
            status: "failed",
            spec,
            error: "failed to solve: process did not complete successfully: exit code: 1",
        });
        await db
            .insert(resourceDeploymentInputs)
            .values({ deploymentId: id, prefix: before!.slug, env: resourceEnv(before!) });
        await db.insert(deploymentLogs).values([
            { deploymentId: id, text: "write /app: no space left on device" },
            { deploymentId: id, text: "exiting" },
        ]);

        const list = (by: Context) =>
            call(appRouter.projects.listFailedResources, undefined, { context: by });

        const [failure] = await list(owner);
        expect(failure).toMatchObject({ deploymentId: id, diskFull: true, canRetry: true });
        expect(JSON.stringify(failure)).not.toContain("nginx");

        const canRetry = async () => (await list(owner))[0]!.canRetry;

        // An image update would run without its pull, and a dropped override with Git's file.
        for (const extra of [{ pull: ["web"] }, { configOverrides: ["app.conf"] }]) {
            await db
                .update(deployments)
                .set({ metadata: { source: "docker", trigger: "manual", ...extra } })
                .where(eq(deployments.id, id));
            await expect(canRetry()).resolves.toBe(false);
        }

        await db.update(deployments).set({ metadata: null }).where(eq(deployments.id, id));

        // Another prefix names other volumes.
        await db
            .update(resourceDeploymentInputs)
            .set({ prefix: "" })
            .where(eq(resourceDeploymentInputs.deploymentId, id));
        await expect(canRetry()).resolves.toBe(false);
        await db
            .update(resourceDeploymentInputs)
            .set({ prefix: before!.slug })
            .where(eq(resourceDeploymentInputs.deploymentId, id));
        await expect(canRetry()).resolves.toBe(true);

        // It restarts what the failed one would have, no more and no less.
        for (const recreate of [true, false]) {
            await db
                .update(resourceDeploymentInputs)
                .set({ recreate })
                .where(eq(resourceDeploymentInputs.deploymentId, id));

            const retry = (input: { recreate: boolean }) =>
                call(
                    appRouter.resources.deploy,
                    {
                        projectId: shop,
                        resourceId: shopStaging,
                        commit: false,
                        retryOf: id,
                        ...input,
                    },
                    { context: owner },
                );

            await expect(list(owner)).resolves.toMatchObject([{ recreate }]);
            await expect(retry({ recreate: !recreate })).rejects.toMatchObject({
                code: "CONFLICT",
            });
            const retried = await retry({ recreate });

            const [inputs] = await db
                .select()
                .from(resourceDeploymentInputs)
                .where(eq(resourceDeploymentInputs.deploymentId, retried.id));

            expect(inputs).toMatchObject({ recreate });
            await db.delete(deployments).where(eq(deployments.id, retried.id));
        }

        // Seeing it doesn't allow deploying it.
        await grant({ projects: ["read"] }, shop, staging);
        await expect(list(context)).resolves.toMatchObject([
            { canRetry: false, canReadLogs: false },
        ]);

        // The same commit, read from another path, may have other config files.
        const source = {
            repositoryUrl: "https://git.example/shop.git",
            branch: "main",
            path: "compose.yaml",
            revision: "a".repeat(40),
            message: "Add it",
            blob: "",
            tree: "",
            autoDeploy: false,
            watchPath: ".",
        };

        const git = deployedGitSource({ gitSource: source, gitConnectionId: null })!;
        await db.update(resources).set({ gitSource: source }).where(eq(resources.id, shopStaging));

        for (const path of [source.path, "other/compose.yaml"]) {
            await db
                .update(deployments)
                .set({ metadata: { source: "git", trigger: "manual", git: { ...git, path } } })
                .where(eq(deployments.id, id));
            await expect(canRetry()).resolves.toBe(path === source.path);
        }

        await db.update(deployments).set({ metadata: null }).where(eq(deployments.id, id));
        await db.update(resources).set({ gitSource: null }).where(eq(resources.id, shopStaging));

        await db
            .update(resources)
            .set({ draftSpec: spec.replace("nginx", "caddy") })
            .where(eq(resources.id, shopStaging));
        await expect(list(owner)).resolves.toMatchObject([{ canRetry: false }]);

        // A button from before the edit doesn't ship it.
        await expect(
            call(
                appRouter.resources.deploy,
                { projectId: shop, resourceId: shopStaging, commit: false, retryOf: id },
                { context: owner },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        await db
            .update(resources)
            .set({ draftSpec: before!.draftSpec })
            .where(eq(resources.id, shopStaging));
        await db.delete(deployments).where(eq(deployments.id, id));
    });

    it("lists resolved problems only where a grant covers them", async () => {
        const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);

        const attempt = (resourceId: string, status: string, minutes: number) => ({
            id: randomUUID(),
            jobId: randomUUID(),
            clusterId,
            resourceId,
            name: "DeployResource",
            status,
            createdAt: at(minutes),
            finishedAt: at(minutes),
        });

        const attempts = [
            // Two failures in a row are one problem, and one that nothing fixed isn't over.
            ...(["ready", "failed", "failed", "ready", "ready", "failed"] as const).map(
                (status, index) => attempt(shopStaging, status, 60 - index * 10),
            ),
            // Failing for longer than the list goes back.
            attempt(shopProduction, "failed", 35 * 24 * 60),
            attempt(shopProduction, "ready", 20),
        ];

        await db.insert(deployments).values(attempts);
        await db.insert(resolvedProblems).values([
            {
                id: randomUUID(),
                clusterId,
                resourceId: shopStaging,
                startedAt: at(9),
                resolvedAt: at(5),
            },
            {
                id: randomUUID(),
                clusterId,
                problem: "unreachable",
                startedAt: at(9),
                resolvedAt: at(5),
            },
        ]);

        const list = (by: Context) =>
            call(appRouter.projects.listFixedDeployments, undefined, { context: by });

        const crashes = (by: Context) =>
            call(appRouter.projects.listResolvedCrashes, undefined, { context: by });

        const listClusters = (by: Context) =>
            call(appRouter.cluster.listResolvedProblems, undefined, { context: by });

        await expect(list(owner)).resolves.toHaveLength(2);
        await expect(crashes(owner)).resolves.toHaveLength(1);
        await expect(listClusters(owner)).resolves.toMatchObject([{ problem: "unreachable" }]);

        await grant({ projects: ["read"] }, shop, staging);
        await expect(list(context)).resolves.toMatchObject([
            {
                id: shopStaging,
                job: "DeployResource",
                startedAt: attempts[1]!.finishedAt,
                resolvedAt: attempts[3]!.finishedAt,
            },
        ]);
        await expect(crashes(context)).rejects.toMatchObject(forbidden);
        await expect(listClusters(context)).rejects.toMatchObject(forbidden);

        // Crash loops take only reading resources, but an uploaded icon's URL the project too.
        const icon = "data:image/png;base64,AA==";
        await db.update(resources).set({ icon }).where(eq(resources.id, shopStaging));
        await db.delete(memberGrants);
        await grant({ resources: ["read"] }, shop, staging);
        await expect(crashes(context)).resolves.toMatchObject([
            { id: shopStaging, icon: null, canOpen: false },
        ]);
        await expect(crashes(owner)).resolves.toMatchObject([
            { icon: expect.stringContaining("/resource-icons/"), canOpen: true },
        ]);
        await expect(list(context)).rejects.toMatchObject(forbidden);
        await db.update(resources).set({ icon: null }).where(eq(resources.id, shopStaging));

        await db.delete(resolvedProblems);
        await db.delete(deployments).where(
            inArray(
                deployments.id,
                attempts.map(({ id }) => id),
            ),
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

    it("refuses taking references to unreadable values into another project", async () => {
        const app = randomUUID();
        const group = randomUUID();
        await db
            .insert(resourceGroups)
            .values({ id: group, projectId: shop, environmentId: staging, name: "apps" });
        await db.insert(resources).values({
            id: app,
            projectId: shop,
            environmentId: staging,
            groupId: group,
            name: "app",
            draftSpec: compose,
            settings: { env: `A={{ ${shopProduction}.TOKEN }}\n` },
        });

        // Production, which holds the value, isn't theirs to read.
        const all = {
            resources: ["read", "write", "secrets", "deploy"],
        } satisfies MemberPermissions;

        await grant(all, shop, staging);
        await grant(all, blog);

        const one = { projectId: shop, resourceId: app, toProjectId: blog };
        const many = { projectId: shop, groupId: group, toProjectId: blog };
        const { copyGroup, copyResource, moveGroup, moveResource } = appRouter.resources;

        const attempts = (by: Context) => [
            () => call(copyResource, { ...one, name: "Copy" }, { context: by }),
            () => call(copyGroup, { ...many, name: "Copies" }, { context: by }),
            () => call(moveResource, one, { context: by }),
            () => call(moveGroup, many, { context: by }),
        ];

        for (const attempt of attempts(context))
            await expect(attempt()).rejects.toMatchObject({
                ...forbidden,
                message: "You don't have access to a referenced resource.",
            });

        // What's running keeps a value whose reference is gone from the Variables.
        const deploymentId = randomUUID();
        await db.insert(deployments).values({
            id: deploymentId,
            jobId: randomUUID(),
            clusterId,
            resourceId: app,
            name: "DeployResource",
            status: "ready",
        });
        await db.insert(resourceDeploymentInputs).values({
            deploymentId,
            prefix: "app",
            env: `A={{ ${shopProduction}.TOKEN }}\n`,
        });
        await db
            .update(resources)
            .set({ settings: { env: "" } })
            .where(eq(resources.id, app));
        await expect(attempts(context)[2]!()).rejects.toMatchObject(forbidden);

        // Beside the original it reads what it already read.
        await expect(
            call(copyResource, { ...one, toProjectId: shop, name: "Copy" }, { context }),
        ).resolves.toMatchObject({ name: "Copy" });
        await expect(attempts(owner)[3]!()).resolves.toMatchObject({ id: group });

        await db.delete(resources).where(inArray(resources.name, ["app", "Copy"]));
        await db.delete(resourceGroups).where(eq(resourceGroups.id, group));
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

        await expect(
            call(
                appRouter.resources.pushGitSource,
                {
                    ...edited,
                    spec: "apiVersion: v1\nkind: Secret\nmetadata: { name: a }\nstringData: { a: (hidden) }\n",
                    expectedRevision: source.revision,
                    message: "Hide it",
                },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("hidden") });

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

    it("patches an app built from Git without seeing its values", async () => {
        const id = randomUUID();
        await db.insert(resources).values({
            id,
            projectId: shop,
            environmentId: staging,
            name: "built",
            draftSpec: compose,
            settings: { env: "# rotate\nA=hunter2\n" },
            gitSource: {
                app: true,
                repositoryUrl: "https://git.example.test/app.git",
                branch: "main",
                path: ".",
                revision: "a".repeat(40),
                message: "",
                blob: "",
                tree: "t",
                watchPath: ".",
                autoDeploy: false,
            },
        });

        const patched = await call(
            publicRouter.resources.update,
            {
                resourceId: id,
                spec: "services:\n  api:\n    image: nginx\n    environment:\n      INLINE: x\n",
                variables: { A: "(hidden)", B: "1" },
            },
            {
                context: {
                    db,
                    session: null,
                    apiKey: {
                        id: "key",
                        name: null,
                        organizationId,
                        permissions: { projects: ["read"], resources: ["read", "write"] },
                    },
                },
            },
        );

        expect(patched).toMatchObject({
            valuesHidden: true,
            variables: { A: "(hidden)", B: "(hidden)" },
        });

        const [row] = await db.select().from(resources).where(eq(resources.id, id));

        expect(row?.settings).toMatchObject({ env: "# rotate\nA=hunter2\nB=1\n" });
        await db.delete(resources).where(eq(resources.id, id));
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

    it("only runs SQL for members who may run commands in resources", async () => {
        const query = () =>
            call(
                appRouter.resources.queryPostgres,
                { projectId: shop, resourceId: shopStaging, clusterId, query: "\\! id" },
                { context },
            );

        const databaseAccess = async () =>
            (
                await call(
                    appRouter.resources.getProjectGraph,
                    { projectId: shop, environmentId: staging },
                    { context },
                )
            ).databaseAccess;

        await grant({ resources: ["read", "write"] }, shop, staging);
        await expect(query()).rejects.toMatchObject(forbidden);
        await expect(databaseAccess()).resolves.toEqual({ query: false, write: true });
        // Its fixed query is fine without exec: it gets as far as finding no PostgreSQL deployed.
        await expect(
            call(
                appRouter.resources.getPostgresRole,
                { projectId: shop, resourceId: shopStaging, clusterId },
                { context },
            ),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

        await db.delete(memberGrants);
        await grant({ resources: ["read", "exec"] }, shop, staging);
        // Allowed, so it gets as far as finding no PostgreSQL deployed.
        await expect(query()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        await expect(databaseAccess()).resolves.toEqual({ query: true, write: false });

        // Not even a full-access key, which passes every permission check.
        await expect(
            call(
                appRouter.resources.queryPostgres,
                { projectId: shop, resourceId: shopStaging, clusterId, query: "\\! id" },
                {
                    context: {
                        db,
                        session: null,
                        apiKey: { id: "full", name: "Full", organizationId, permissions: null },
                    },
                },
            ),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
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

    it.each([
        ["InitializeCluster", null, "clusters"],
        ["ProvisionCluster", null, "clusters"],
        ["AddMachine", null, "clusters"],
        ["UpdateUncloud", null, "clusters"],
        ["ProvisionSandbox", shopProduction, "sandboxes"],
        ["DestroySandbox", shopProduction, "sandboxes"],
    ] as const)(
        "needs the permission that starts %s to cancel or delete it",
        async (name, resourceId, domain) => {
            const deploymentId = randomUUID();
            await db
                .insert(deployments)
                .values({ id: deploymentId, jobId: deploymentId, clusterId, resourceId, name });
            await grant({ resources: ["read", "deploy"] });

            const { cancelDeployment, deleteDeployment } = appRouter.cluster;

            for (const procedure of [cancelDeployment, deleteDeployment])
                await expect(call(procedure, { deploymentId }, { context })).rejects.toMatchObject(
                    forbidden,
                );

            await db.delete(memberGrants);
            await grant({ resources: ["read", "deploy"], [domain]: ["write"] });
            await call(cancelDeployment, { deploymentId }, { context });
            await call(deleteDeployment, { deploymentId }, { context });
        },
    );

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
            const organization = await insertUserWithOrganization(
                db,
                "owner",
                "Owner",
                "owner@x.test",
            );

            await db.$client.query(
                `INSERT INTO apikey (id, reference_id, key, permissions, created_at, updated_at) VALUES
                 ('reads', $1, 'a', '{"resources":["read","deploy"]}', now(), now()),
                 ('writes', $1, 'b', '{"resources":["write"]}', now(), now()),
                 ('broken', $1, 'c', 'not json', now(), now()),
                 ('everything', $1, 'd', NULL, now(), now())`,
                [organization],
            );
            await migrate(db, { migrationsFolder: migrations });

            expect(await db.select().from(memberGrants)).toEqual([
                expect.objectContaining({
                    projectId: null,
                    environmentId: null,
                    permissions: {
                        ...memberScopeCatalog,
                        resources: expect.arrayContaining([...memberScopeCatalog.resources]),
                    },
                }),
            ]);

            const { rows } = await db.$client.query(
                "SELECT id, permissions FROM apikey ORDER BY id",
            );

            // Whatever could read a resource keeps seeing its values.
            expect(rows).toEqual([
                { id: "broken", permissions: "not json" },
                { id: "everything", permissions: null },
                { id: "reads", permissions: '{"resources": ["read", "secrets", "deploy"]}' },
                { id: "writes", permissions: '{"resources":["write"]}' },
            ]);
        } finally {
            await db.$client.end();
            await dropTestDatabase(admin, name);
            await admin.$client.end();
            rmSync(before, { recursive: true });
        }
    }, 30_000);
});
