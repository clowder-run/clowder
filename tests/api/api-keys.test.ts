import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call, walkProcedureContractsSync } from "@orpc/server";
import { createDb } from "@clowder/db";
import { hashApiKey, verifyApiKey } from "@clowder/db/api-keys";
import { listUserOrganizations } from "@clowder/db/organizations";
import { apikey, clusters, environments, projects, resources } from "@clowder/db/schema/index";
import { setSignupsEnabled } from "@clowder/db/settings";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import * as v from "valibot";

import type { Context } from "../../packages/api/src/context";
import { publicRouter } from "../../packages/api/src/public-api";
import { appRouter } from "../../packages/api/src/routers";
import { getScopeMeta } from "../../packages/api/src/scopes";
import { createAuth } from "../../packages/auth/src";
import { dropTestDatabase } from "../database";

// Session-only or public endpoints that API keys can never call (so they don't carry a scope).
const unscopedAppProcedures = new Set([
    "healthCheck",
    "projects.setFavorite",
    "terminal.open",
    "terminal.send",
]);

const sessionOnlyPrefixes = new Set(["admin", "apiKeys", "audit", "oidc"]);

describe("API key scope tags", () => {
    it("tags every API-key-reachable appRouter procedure with a scope", () => {
        const missing: string[] = [];

        walkProcedureContractsSync(appRouter, (procedure, path) => {
            const name = path.join(".");

            if (sessionOnlyPrefixes.has(path[0] ?? "") || unscopedAppProcedures.has(name)) return;

            if (!getScopeMeta(procedure)) missing.push(name);
        });

        expect(missing).toEqual([]);
    });

    it("tags every publicRouter (/api/v1) procedure with a scope", () => {
        const missing: string[] = [];

        walkProcedureContractsSync(publicRouter, (procedure, path) => {
            if (!getScopeMeta(procedure)) missing.push(path.join("."));
        });

        expect(missing).toEqual([]);
    });
});

describe("organization API keys (PostgreSQL)", () => {
    const databaseName = `clowder_apikey_test_${randomUUID().replaceAll("-", "")}`;
    const baseURL = "http://localhost:5173";
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let auth: ReturnType<typeof createAuth>;
    let ownerContext: Context;
    let organizationId: string;
    let clusterId: string;
    let projectAId: string;
    let projectBId: string;
    let stagingEnvId: string;
    let resourceAProdId: string;
    let resourceAStagingId: string;
    let resourceBProdId: string;

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });
        await setSignupsEnabled(db, true);

        auth = createAuth(
            { APP_URL: baseURL, APP_SECRET: "test-secret-that-is-long-enough-123" },
            db,
        );

        const response = await auth.handler(
            new Request(`${baseURL}/api/auth/sign-up/email`, {
                method: "POST",
                headers: { origin: baseURL, "content-type": "application/json" },
                body: JSON.stringify({
                    name: "Owner",
                    email: "owner@example.test",
                    password: "test-password-long-enough",
                }),
            }),
        );

        expect(response.status).toBe(200);

        const { user } = v.parse(
            v.object({ user: v.object({ id: v.string() }) }),
            await response.json(),
        );

        const headers = new Headers({
            cookie: response.headers
                .getSetCookie()
                .map((c) => c.split(";")[0])
                .join("; "),
        });

        await auth.api.createOrganization({
            body: { name: "Owner workspace", slug: "owner-workspace" },
            headers,
        });

        const [organization] = await listUserOrganizations(db, user.id);
        organizationId = organization!.id;

        const session = await auth.api.getSession({ headers });
        ownerContext = { db, session };

        // Seed cluster, two projects, a staging environment on Project A, and resources.
        clusterId = randomUUID();
        projectAId = randomUUID();
        projectBId = randomUUID();
        stagingEnvId = randomUUID();
        resourceAProdId = randomUUID();
        resourceAStagingId = randomUUID();
        resourceBProdId = randomUUID();

        await db.insert(clusters).values({
            id: clusterId,
            name: "Main",
            organizationId,
            sidecarUrl: "http://127.0.0.1:9",
            sidecarToken: "t",
        });

        await db.insert(projects).values([
            { id: projectAId, name: "Alpha", clusterId },
            { id: projectBId, name: "Beta", clusterId },
        ]);

        await db
            .insert(environments)
            .values({ id: stagingEnvId, projectId: projectAId, name: "staging" });

        await db.insert(resources).values([
            {
                id: resourceAProdId,
                projectId: projectAId,
                environmentId: projectAId,
                name: "alpha-prod-api",
                draftSpec: "services:\n  api:\n    image: nginx\n",
            },
            {
                id: resourceAStagingId,
                projectId: projectAId,
                environmentId: stagingEnvId,
                name: "alpha-staging-api",
                draftSpec: "services:\n  api:\n    image: nginx\n",
            },
            {
                id: resourceBProdId,
                projectId: projectBId,
                environmentId: projectBId,
                name: "beta-prod-api",
                draftSpec: "services:\n  api:\n    image: nginx\n",
            },
        ]);
    });

    afterAll(async () => {
        await db?.$client.end();

        if (admin) await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    // Mirrors apps/web/src/context.ts.
    async function keyContext(rawKey: string): Promise<Context> {
        const verified = await verifyApiKey(db, rawKey);

        return {
            db,
            session: null,
            apiKey: verified.status === "valid" ? verified.apiKey : null,
            apiKeyExpired: verified.status === "expired",
        };
    }

    it("creates, verifies, updates and revokes a full-access key", async () => {
        const created = await call(
            appRouter.apiKeys.create,
            { name: "ci" },
            { context: ownerContext },
        );

        expect(created.key.startsWith("clowder_")).toBe(true);
        expect(created.permissions).toBeNull();
        expect(created.targetScope).toBe("all");

        const context = await keyContext(created.key);
        expect(context.apiKey?.organizationId).toBe(organizationId);
        await expect(
            call(appRouter.cluster.listClusters, undefined, { context }),
        ).resolves.toBeDefined();

        // API keys can never manage API keys.
        await expect(call(appRouter.apiKeys.list, undefined, { context })).rejects.toMatchObject({
            code: "UNAUTHORIZED",
        });

        const wrong = await keyContext(
            "clowder_not-a-real-key-at-all-000000000000000000000000000000",
        );

        await expect(
            call(appRouter.cluster.listClusters, undefined, { context: wrong }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

        await call(appRouter.apiKeys.delete, { keyId: created.id }, { context: ownerContext });
        expect((await keyContext(created.key)).apiKey).toBeNull();
    });

    it("keeps legacy unscoped keys (Better Auth hash + null permissions) working", async () => {
        const raw = "clowder_legacykeyvalue0123456789abcdef0123456789abcdef";
        const now = new Date();

        await db.insert(apikey).values({
            id: "legacy_better_auth_id_12345",
            configId: "default",
            name: "Legacy CI",
            start: "clowde",
            referenceId: organizationId,
            prefix: "clowder_",
            key: hashApiKey(raw),
            enabled: true,
            rateLimitEnabled: false,
            requestCount: 0,
            createdAt: now,
            updatedAt: now,
            permissions: null,
        });

        const context = await keyContext(raw);
        expect(context.apiKey).toMatchObject({
            id: "legacy_better_auth_id_12345",
            permissions: null,
            targets: { scope: "all" },
        });

        await expect(
            call(publicRouter.projects.list, undefined, { context }),
        ).resolves.toHaveLength(2);

        await call(
            appRouter.apiKeys.delete,
            { keyId: "legacy_better_auth_id_12345" },
            { context: ownerContext },
        );
    });

    it("enforces permission scopes on both appRouter and publicRouter", async () => {
        const created = await call(
            appRouter.apiKeys.create,
            {
                name: "Read only projects",
                permissions: { projects: ["read"], resources: ["read"] },
                targets: { scope: "all" },
            },
            { context: ownerContext },
        );

        const context = await keyContext(created.key);

        await expect(
            call(publicRouter.projects.list, undefined, { context }),
        ).resolves.toHaveLength(2);

        await expect(
            call(publicRouter.resources.get, { resourceId: resourceAProdId }, { context }),
        ).resolves.toMatchObject({ id: resourceAProdId });

        // Missing `clusters:read` scope.
        await expect(
            call(appRouter.cluster.listClusters, undefined, { context }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Missing `resources:write` scope.
        await expect(
            call(
                publicRouter.resources.update,
                { resourceId: resourceAProdId, name: "nope" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Missing `projects:write` scope.
        await expect(
            call(
                publicRouter.projects.update,
                { projectId: projectAId, name: "Nope" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Editing the key immediately grants the updated scope.
        await call(
            appRouter.apiKeys.update,
            {
                keyId: created.id,
                permissions: { projects: ["read"], resources: ["read"], clusters: ["read"] },
            },
            { context: ownerContext },
        );

        const updatedContext = await keyContext(created.key);
        await expect(
            call(appRouter.cluster.listClusters, undefined, { context: updatedContext }),
        ).resolves.toBeDefined();

        await call(appRouter.apiKeys.delete, { keyId: created.id }, { context: ownerContext });
    });

    it("enforces project and environment targeting without escalating when targets are deleted", async () => {
        const created = await call(
            appRouter.apiKeys.create,
            {
                name: "Alpha staging only",
                permissions: {
                    projects: ["read", "write"],
                    environments: ["read", "write"],
                    resources: ["read", "write", "deploy"],
                },
                targets: {
                    scope: "selected",
                    projects: [{ projectId: projectAId, environmentIds: [stagingEnvId] }],
                },
            },
            { context: ownerContext },
        );

        const context = await keyContext(created.key);

        // Lists only Alpha.
        const listedProjects = await call(publicRouter.projects.list, undefined, { context });
        expect(listedProjects.map((p) => p.id)).toEqual([projectAId]);

        // Lists only staging environment on Alpha.
        const listedEnvs = await call(
            publicRouter.environments.list,
            { projectId: projectAId },
            { context },
        );

        expect(listedEnvs.map((e) => e.id)).toEqual([stagingEnvId]);

        // Lists only staging resources on Alpha when environmentId is omitted.
        const listedResources = await call(
            publicRouter.resources.list,
            { projectId: projectAId },
            { context },
        );

        expect(listedResources.map((r) => r.id)).toEqual([resourceAStagingId]);

        // Can read staging resource; denied on Alpha production and Beta production.
        await expect(
            call(publicRouter.resources.get, { resourceId: resourceAStagingId }, { context }),
        ).resolves.toMatchObject({ id: resourceAStagingId });

        await expect(
            call(publicRouter.resources.get, { resourceId: resourceAProdId }, { context }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(
            call(publicRouter.resources.get, { resourceId: resourceBProdId }, { context }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Restricted to a subset of environments: cannot create new org projects, rename Alpha,
        // or create new environments on Alpha.
        await expect(
            call(publicRouter.projects.create, { name: "Gamma", clusterId }, { context }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(
            call(
                publicRouter.projects.update,
                { projectId: projectAId, name: "Renamed" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(
            call(
                publicRouter.environments.create,
                { projectId: projectAId, name: "qa" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Cascade safety: create a throwaway environment, lock a key to it, delete the environment,
        // and confirm the key now accesses nothing rather than escalating.
        const tempEnvId = randomUUID();
        await db
            .insert(environments)
            .values({ id: tempEnvId, projectId: projectAId, name: "temp" });

        const tempKey = await call(
            appRouter.apiKeys.create,
            {
                name: "Temp env key",
                permissions: { projects: ["read"], environments: ["read"], resources: ["read"] },
                targets: {
                    scope: "selected",
                    projects: [{ projectId: projectAId, environmentIds: [tempEnvId] }],
                },
            },
            { context: ownerContext },
        );

        await db.delete(environments).where(eq(environments.id, tempEnvId));

        const afterDelete = await keyContext(tempKey.key);

        expect(
            await call(
                publicRouter.environments.list,
                { projectId: projectAId },
                { context: afterDelete },
            ),
        ).toEqual([]);

        await expect(
            call(
                publicRouter.resources.get,
                { resourceId: resourceAProdId },
                { context: afterDelete },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await call(appRouter.apiKeys.delete, { keyId: created.id }, { context: ownerContext });
        await call(appRouter.apiKeys.delete, { keyId: tempKey.id }, { context: ownerContext });
    });

    it("marks expired keys instead of deleting them and lets owners renew them", async () => {
        // Past expiration is refused at creation.
        await expect(
            call(
                appRouter.apiKeys.create,
                { name: "Already expired", expiresAt: new Date(Date.now() - 60_000) },
                { context: ownerContext },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const future = new Date(Date.now() + 86_400_000);

        const created = await call(
            appRouter.apiKeys.create,
            { name: "Short lived", expiresAt: future },
            { context: ownerContext },
        );

        // Expire it in DB to simulate passage of time.
        const past = new Date(Date.now() - 10_000);
        await db.update(apikey).set({ expiresAt: past }).where(eq(apikey.id, created.id));

        const expiredContext = await keyContext(created.key);
        expect(expiredContext.apiKey).toBeNull();
        expect(expiredContext.apiKeyExpired).toBe(true);

        await expect(
            call(publicRouter.projects.list, undefined, { context: expiredContext }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "This API key has expired." });

        // Still present in DB and flagged as expired in list.
        const listed = await call(appRouter.apiKeys.list, undefined, { context: ownerContext });
        const row = listed.find((item) => item.id === created.id);
        expect(row).toMatchObject({ id: created.id, expired: true });

        // Renewing by updating expiresAt restores access.
        await call(
            appRouter.apiKeys.update,
            { keyId: created.id, expiresAt: new Date(Date.now() + 86_400_000) },
            { context: ownerContext },
        );

        const renewedContext = await keyContext(created.key);
        expect(renewedContext.apiKey?.id).toBe(created.id);
        expect(renewedContext.apiKeyExpired).toBe(false);

        await expect(
            call(publicRouter.projects.list, undefined, { context: renewedContext }),
        ).resolves.toHaveLength(2);

        await call(appRouter.apiKeys.delete, { keyId: created.id }, { context: ownerContext });
    });
});
