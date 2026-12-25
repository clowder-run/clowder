import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call, walkProcedureContractsSync } from "@orpc/server";
import { createDb } from "@clowder/db";
import { hashApiKey, verifyApiKey } from "@clowder/db/api-keys";
import { listUserOrganizations } from "@clowder/db/organizations";
import {
    apikey,
    auditLogs,
    clusters,
    deployments,
    environments,
    projects,
    resources,
    s3Buckets,
    s3Connections,
    volumes,
} from "@clowder/db/schema/index";
import { setSignupsEnabled } from "@clowder/db/settings";
import { desc, eq } from "drizzle-orm";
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
const unscopedAppProcedures = new Set(["healthCheck", "terminal.open", "terminal.send"]);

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

        const lastRequest = async () =>
            (await db.select().from(apikey).where(eq(apikey.id, created.id)))[0]!.lastRequest!;

        // Saved to the minute, so parallel calls don't wait to write the same row.
        const first = await lastRequest();
        await keyContext(created.key);
        expect(await lastRequest()).toEqual(first);

        const old = new Date(Date.now() - 2 * 60_000);
        await db.update(apikey).set({ lastRequest: old }).where(eq(apikey.id, created.id));
        await keyContext(created.key);
        expect((await lastRequest()).getTime()).toBeGreaterThan(old.getTime());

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
        // Precomputed SHA-256 base64url (unpadded) digest matching @better-auth/api-key.
        const expectedDigest = "lZR7U62tSYh98Npp_XVYjKWqKcwiyvjKCDWj61Eqoxs";
        const now = new Date();

        expect(hashApiKey(raw)).toBe(expectedDigest);

        await db.insert(apikey).values({
            id: "legacy_better_auth_id_12345",
            configId: "default",
            name: "Legacy CI",
            start: "clowde",
            referenceId: organizationId,
            prefix: "clowder_",
            key: expectedDigest,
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

    it("blocks indirect secret reads through cross-resource references and syncs", async () => {
        const prodSecretId = randomUUID();
        const stagingDbId = randomUUID();
        const forkedEnvId = randomUUID();
        const bucketConnId = randomUUID();
        const bucketResourceId = randomUUID();

        await db.insert(environments).values({
            id: forkedEnvId,
            projectId: projectAId,
            name: "staging-fork",
            parentId: projectAId,
        });

        await db.insert(s3Connections).values({
            id: bucketConnId,
            organizationId,
            name: "R2",
            provider: "generic",
            endpoint: "https://s3.example.test",
            region: "auto",
            forcePathStyle: true,
            encryptedCredentials: "unused",
        });

        await db.insert(resources).values([
            {
                id: prodSecretId,
                projectId: projectAId,
                environmentId: projectAId,
                name: "prod-secrets",
                type: "compose",
                draftSpec: "services:\n  api:\n    image: nginx\n",
                settings: { env: "SUPER_SECRET=top-secret-prod-value\n" },
            },
            {
                id: stagingDbId,
                projectId: projectAId,
                environmentId: forkedEnvId,
                name: "staging-db",
                type: "database",
                draftSpec: "services:\n  postgres:\n    image: postgres:17\n",
                settings: {
                    engine: "postgresql",
                    env: `POSTGRES_USER=app\nPOSTGRES_PASSWORD={{ ${prodSecretId}.SUPER_SECRET }}\nPOSTGRES_DB=app\n`,
                },
            },
            {
                id: bucketResourceId,
                projectId: projectAId,
                environmentId: forkedEnvId,
                name: "staging-bucket",
                type: "bucket",
            },
        ]);

        await db.insert(s3Buckets).values({
            resourceId: bucketResourceId,
            connectionId: bucketConnId,
            name: "staging-bucket",
            status: "ready",
            requestedAt: new Date(),
        });

        const stagingKey = await call(
            appRouter.apiKeys.create,
            {
                name: "Staging fork key",
                permissions: {
                    projects: ["read"],
                    environments: ["read", "write"],
                    resources: ["read", "secrets", "write"],
                },
                targets: {
                    scope: "selected",
                    projects: [{ projectId: projectAId, environmentIds: [forkedEnvId] }],
                },
            },
            { context: ownerContext },
        );

        const context = await keyContext(stagingKey.key);

        // getConnection refuses resolving a reference to a blocked environment.
        await expect(
            call(
                appRouter.resources.getConnection,
                { clusterId, projectId: projectAId, resourceId: stagingDbId },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // publicRouter.resources.get never leaks blocked reference values through builtins.
        const publicAppId = randomUUID();

        await db.insert(resources).values({
            id: publicAppId,
            projectId: projectAId,
            environmentId: forkedEnvId,
            name: "staging-web",
            type: "compose",
            draftSpec:
                "services:\n  web:\n    image: nginx\n    x-ports:\n      - ${PUBLIC_HOST}:80/http\n",
            settings: {
                env: `PUBLIC_HOST={{ ${prodSecretId}.SUPER_SECRET }}.example.test\n`,
            },
        });

        const publicResource = await call(
            publicRouter.resources.get,
            { resourceId: publicAppId },
            { context },
        );

        expect(JSON.stringify(publicResource.builtins)).not.toContain("top-secret-prod-value");

        // updateVariables refuses introducing a reference to a blocked environment or a bucket without buckets:credentials.
        await expect(
            call(
                appRouter.resources.updateVariables,
                {
                    projectId: projectAId,
                    resourceId: stagingDbId,
                    env: `LEAK={{ ${prodSecretId}.SUPER_SECRET }}\n`,
                },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(
            call(
                appRouter.resources.updateVariables,
                {
                    projectId: projectAId,
                    resourceId: stagingDbId,
                    env: `KEY={{ ${bucketResourceId}.S3_SECRET_ACCESS_KEY }}\n`,
                },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // listVariableReferences hides resources from blocked environments and buckets without buckets:read.
        const refs = await call(
            appRouter.resources.listVariableReferences,
            { projectId: projectAId, resourceId: stagingDbId },
            { context },
        );

        expect(refs.some((ref) => ref.id === prodSecretId)).toBe(false);
        expect(refs.some((ref) => ref.id === bucketResourceId)).toBe(false);

        // syncEnvironment refuses pulling from a parent environment outside the key's targets.
        await expect(
            call(
                appRouter.environments.syncEnvironment,
                { projectId: projectAId, environmentId: forkedEnvId },
                { context },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // listActivity refuses environment-restricted keys because audit rows span the whole project.
        await expect(
            call(appRouter.projects.listActivity, { projectId: projectAId }, { context }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Whole-project keys can still read project activity.
        const wholeProjectKey = await call(
            appRouter.apiKeys.create,
            {
                name: "Alpha whole project",
                permissions: { projects: ["read"] },
                targets: {
                    scope: "selected",
                    projects: [{ projectId: projectAId, environmentIds: null }],
                },
            },
            { context: ownerContext },
        );

        await expect(
            call(
                appRouter.projects.listActivity,
                { projectId: projectAId },
                { context: await keyContext(wholeProjectKey.key) },
            ),
        ).resolves.toMatchObject({ events: expect.any(Array) });

        await call(appRouter.apiKeys.delete, { keyId: stagingKey.id }, { context: ownerContext });
        await call(
            appRouter.apiKeys.delete,
            { keyId: wholeProjectKey.id },
            { context: ownerContext },
        );
    });

    it("preserves omitted fields on partial update and audits permission, target, and expiry changes", async () => {
        const expiry = new Date(Date.now() + 86_400_000);

        const created = await call(
            appRouter.apiKeys.create,
            {
                name: "Deploy key",
                permissions: { projects: ["read"], resources: ["read", "deploy"] },
                targets: {
                    scope: "selected",
                    projects: [{ projectId: projectAId, environmentIds: [stagingEnvId] }],
                },
                expiresAt: expiry,
            },
            { context: ownerContext },
        );

        // Rename-only update leaves permissions, targets, and expiresAt intact.
        await call(
            appRouter.apiKeys.update,
            { keyId: created.id, name: "Renamed deploy key" },
            { context: ownerContext },
        );

        const afterRename = await keyContext(created.key);
        expect(afterRename.apiKey).toMatchObject({
            name: "Renamed deploy key",
            permissions: { projects: ["read"], resources: ["read", "deploy"] },
            targets: { scope: "selected" },
        });

        // Permission/target/expiry update is recorded with structured details in audit_logs.
        const nextExpiry = new Date(Date.now() + 2 * 86_400_000);

        await call(
            appRouter.apiKeys.update,
            {
                keyId: created.id,
                permissions: { projects: ["read"] },
                targets: { scope: "all" },
                expiresAt: nextExpiry,
            },
            { context: ownerContext },
        );

        const logs = await db
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.targetId, created.id))
            .orderBy(desc(auditLogs.id));

        expect(logs[0]).toMatchObject({
            action: "api_key.update",
            details: {
                permissions: "projects:read",
                targetScope: "all",
                expiresAt: nextExpiry.toISOString(),
            },
        });

        const createLog = logs.find((entry) => entry.action === "api_key.create");

        expect(createLog?.details).toMatchObject({
            name: "Deploy key",
            targetScope: "selected",
            targetProjects: 1,
            expiresAt: expiry.toISOString(),
        });

        await call(appRouter.apiKeys.delete, { keyId: created.id }, { context: ownerContext });
    });

    it("stops watchEnvironments when API key access is revoked mid-stream", async () => {
        const watchedEnvId = randomUUID();
        await db
            .insert(environments)
            .values({ id: watchedEnvId, projectId: projectAId, name: "watched" });

        const key = await call(
            appRouter.apiKeys.create,
            {
                name: "Stream watcher",
                permissions: { environments: ["read"] },
                targets: {
                    scope: "selected",
                    projects: [{ projectId: projectAId, environmentIds: [watchedEnvId] }],
                },
            },
            { context: ownerContext },
        );

        const context = await keyContext(key.key);
        const controller = new AbortController();

        const stream = await call(
            appRouter.environments.watchEnvironments,
            { projectId: projectAId },
            { context, signal: controller.signal },
        );

        const iterator = stream[Symbol.asyncIterator]();

        try {
            const first = await iterator.next();
            expect(first.done).toBe(false);
            expect(first.value?.map((env: { id: string }) => env.id)).toEqual([watchedEnvId]);

            // Revoke the key's environments:read scope, then trigger an environment change.
            await call(
                appRouter.apiKeys.update,
                { keyId: key.id, permissions: { projects: ["read"] } },
                { context: ownerContext },
            );

            await call(
                appRouter.environments.renameEnvironment,
                { projectId: projectAId, environmentId: watchedEnvId, name: "watched-renamed" },
                { context: ownerContext },
            );

            await expect(iterator.next()).rejects.toMatchObject({ code: "FORBIDDEN" });
        } finally {
            controller.abort();
            await iterator.return?.(undefined).catch(() => {});
            await call(appRouter.apiKeys.delete, { keyId: key.id }, { context: ownerContext });
            await db.delete(environments).where(eq(environments.id, watchedEnvId));
        }
    });

    it("keeps a targeted key off other projects' unused volumes", async () => {
        const ownVolumeId = randomUUID();
        const otherVolumeId = randomUUID();
        const otherCardId = randomUUID();
        const ownCardId = randomUUID();

        await db.insert(resources).values([
            { id: ownCardId, projectId: projectAId, environmentId: projectAId, name: "own-data" },
            { id: otherCardId, projectId: projectBId, environmentId: projectBId, name: "b-data" },
        ]);

        await db.insert(volumes).values([
            { id: ownVolumeId, clusterId, resourceId: ownCardId, name: "own-data" },
            { id: otherVolumeId, clusterId, resourceId: otherCardId, name: "b-data" },
        ]);

        const readOnlyVolumeKey = await call(
            appRouter.apiKeys.create,
            {
                name: "Alpha sandboxes (volumes read-only)",
                permissions: { sandboxes: ["read", "write"], volumes: ["read"] },
                targets: {
                    scope: "selected",
                    projects: [{ projectId: projectAId, environmentIds: null }],
                },
            },
            { context: ownerContext },
        );

        const readOnlyVolumeContext = await keyContext(readOnlyVolumeKey.key);

        const key = await call(
            appRouter.apiKeys.create,
            {
                name: "Alpha sandboxes",
                permissions: { sandboxes: ["read", "write"], volumes: ["read", "write"] },
                targets: {
                    scope: "selected",
                    projects: [{ projectId: projectAId, environmentIds: null }],
                },
            },
            { context: ownerContext },
        );

        const context = await keyContext(key.key);

        const input = {
            projectId: projectAId,
            clusterId,
            // Already pinned, so creating never reaches a registry.
            image: `pkg.bar/sandbox:latest@sha256:${"a".repeat(64)}`,
            password: "test-password",
        };

        // Without volumes:write, even the project's own unused volume cannot be claimed.
        await expect(
            call(
                appRouter.sandboxes.create,
                { ...input, volumeId: ownVolumeId },
                { context: readOnlyVolumeContext },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        const taken = { ...input, volumeId: otherVolumeId };

        await expect(call(appRouter.sandboxes.create, taken, { context })).rejects.toMatchObject({
            code: "FORBIDDEN",
        });
        await expect(call(publicRouter.sandboxes.create, taken, { context })).rejects.toMatchObject(
            { code: "FORBIDDEN" },
        );

        await expect(
            db.select().from(volumes).where(eq(volumes.id, otherVolumeId)),
        ).resolves.toMatchObject([{ resourceId: otherCardId }]);
        await expect(
            db.select().from(resources).where(eq(resources.id, otherCardId)),
        ).resolves.toHaveLength(1);

        await expect(
            call(appRouter.volumes.listUnused, { clusterId }, { context }),
        ).resolves.toMatchObject([{ id: ownVolumeId }]);
        await expect(
            call(appRouter.volumes.listUnused, { clusterId }, { context: ownerContext }),
        ).resolves.toHaveLength(2);

        await expect(
            call(publicRouter.sandboxes.create, { ...input, volumeId: ownVolumeId }, { context }),
        ).resolves.toMatchObject({ projectId: projectAId });

        await call(
            appRouter.apiKeys.delete,
            { keyId: readOnlyVolumeKey.id },
            { context: ownerContext },
        );
        await call(appRouter.apiKeys.delete, { keyId: key.id }, { context: ownerContext });
    });

    it("requires resources:read to fork an environment and filters cluster.listDeployments by resource read access", async () => {
        const envOnlyKey = await call(
            appRouter.apiKeys.create,
            {
                name: "Environments write only",
                permissions: { environments: ["read", "write"] },
                targets: { scope: "all" },
            },
            { context: ownerContext },
        );

        const clusterOnlyKey = await call(
            appRouter.apiKeys.create,
            {
                name: "Clusters read only",
                permissions: { clusters: ["read"] },
                targets: { scope: "all" },
            },
            { context: ownerContext },
        );

        const envOnlyContext = await keyContext(envOnlyKey.key);
        const clusterOnlyContext = await keyContext(clusterOnlyKey.key);

        try {
            await expect(
                call(
                    appRouter.environments.createEnvironment,
                    { projectId: projectAId, name: "fork-denied", forkFromId: projectAId },
                    { context: envOnlyContext },
                ),
            ).rejects.toMatchObject({ code: "FORBIDDEN" });

            const depResourceId = randomUUID();
            const depId = randomUUID();
            await db.insert(resources).values({
                id: depResourceId,
                projectId: projectAId,
                environmentId: projectAId,
                name: "hidden-deploy",
            });
            await db.insert(deployments).values({
                id: depId,
                jobId: depId,
                clusterId,
                resourceId: depResourceId,
                name: "DeployResource",
                status: "ready",
                spec: "services:\n  app:\n    image: nginx\n",
            });

            const clusterOnlyRows = await call(
                appRouter.cluster.listDeployments,
                { clusterId },
                { context: clusterOnlyContext },
            );

            expect(clusterOnlyRows.find((row) => row.id === depId)).toBeUndefined();

            const ownerRows = await call(
                appRouter.cluster.listDeployments,
                { clusterId },
                { context: ownerContext },
            );

            expect(ownerRows.find((row) => row.id === depId)).toBeDefined();

            // Visibility is filtered in SQL before LIMIT, so older cluster-level deployments stay
            // visible even when newer resource deployments exceed the requested limit.
            const clusterDepId = randomUUID();
            const otherResourceId = randomUUID();
            const hiddenDepIds = Array.from({ length: 5 }, () => randomUUID());

            await db.insert(resources).values({
                id: otherResourceId,
                projectId: projectBId,
                environmentId: projectBId,
                name: "noisy-b",
            });
            await db.insert(deployments).values([
                {
                    id: clusterDepId,
                    jobId: clusterDepId,
                    clusterId,
                    resourceId: null,
                    name: "InitializeCluster",
                    status: "ready",
                    createdAt: new Date(Date.now() - 60_000),
                },
                ...hiddenDepIds.map((id, index) => ({
                    id,
                    jobId: id,
                    clusterId,
                    resourceId: otherResourceId,
                    name: "DeployResource",
                    status: "ready" as const,
                    createdAt: new Date(Date.now() + (index + 1) * 1000),
                })),
            ]);

            const clusterLimitedRows = await call(
                appRouter.cluster.listDeployments,
                { clusterId, limit: 2 },
                { context: clusterOnlyContext },
            );

            expect(clusterLimitedRows.map((row) => row.id)).toContain(clusterDepId);
            expect(clusterLimitedRows.every((row) => row.resourceId === null)).toBe(true);

            await db.delete(deployments).where(eq(deployments.id, clusterDepId));
            await db.delete(deployments).where(eq(deployments.resourceId, otherResourceId));
            await db.delete(resources).where(eq(resources.id, otherResourceId));
            await db.delete(deployments).where(eq(deployments.id, depId));
            await db.delete(resources).where(eq(resources.id, depResourceId));
        } finally {
            await call(
                appRouter.apiKeys.delete,
                { keyId: envOnlyKey.id },
                { context: ownerContext },
            );
            await call(
                appRouter.apiKeys.delete,
                { keyId: clusterOnlyKey.id },
                { context: ownerContext },
            );
        }
    });
});
