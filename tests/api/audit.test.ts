import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call, ORPCError, walkProcedureContractsSync, type AnyProcedure } from "@orpc/server";
import { createDb } from "@clowder/db";
import { deleteExpiredAuditLogs } from "@clowder/db/audit";
import type { AuditAction } from "@clowder/db/audit-actions";
import { listUserOrganizations } from "@clowder/db/organizations";
import { auditLogs, clusters, deployments, projects, resources } from "@clowder/db/schema/index";
import { setSignupsEnabled } from "@clowder/db/settings";
import { asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import * as v from "valibot";

import { createAuth, CLIENT_IP_HEADER } from "../../packages/auth/src";
import { declaredFields, getAuditMeta } from "../../packages/api/src/audit";
import type { Context } from "../../packages/api/src/context";
import { appRouter } from "../../packages/api/src/routers";
import { dropTestDatabase } from "../database";

// Reads, connection tests and personal view state. A new procedure belongs here or gets `audit`.
const unaudited = [
    "admin.activity",
    "admin.getSettings",
    "admin.latestRelease",
    "admin.listAuditLogs",
    "admin.listOrganizations",
    "admin.listUsers",
    "admin.overview",
    "apiKeys.list",
    "apiKeys.listTargets",
    "audit.actors",
    "audit.list",
    "backups.active",
    "backups.get",
    "backups.list",
    "backups.logs",
    "buckets.downloadUrl",
    "buckets.get",
    "buckets.listFiles",
    "connections.check",
    "connections.getActivity",
    "connections.getRepositories",
    "connections.list",
    "connections.listFiles",
    "connections.listResources",
    "connections.oauthSetup",
    "connections.readFile",
    "connections.testConnection",
    "environments.listEnvironments",
    "environments.watchEnvironments",
    "healthCheck",
    "notifications.list",
    "notifications.test",
    "oidc.list",
    "projects.getProject",
    "projects.listActivity",
    "cluster.listUnhealthyClusters",
    "projects.listCrashingResources",
    "projects.listFailedResources",
    "projects.listFixedDeployments",
    "projects.listResolvedCrashes",
    "cluster.listResolvedProblems",
    "projects.listProjectOverviews",
    "projects.listProjects",
    "projects.setCanvasLayout",
    "projects.setFavorite",
    "registries.list",
    "resources.describePods",
    // The dashboard runs these on its own, so recording them would bury everything else.
    "resources.getConnection",
    "resources.queryPostgres",
    "resources.readConfigFile",
    "resources.searchDockerImages",
    "resources.searchLogs",
    "resources.streamLogs",
    "s3.get",
    "s3.list",
    "s3.test",
    "sandboxes.compose",
    "sandboxes.get",
    "sandboxes.images.list",
    "sandboxes.list",
    "terminal.send",
    "volumes.listUnused",
    "volumes.storageClasses",
];

const readPrefix = /^(?:cluster|resources)\.(?:get|list|stream|watch|healthz$|runHealthCheck$)/u;

describe("audit tags", () => {
    const untagged: string[] = [];
    const unknownDetails: string[] = [];

    walkProcedureContractsSync(appRouter, (procedure, path) => {
        const name = path.join(".");
        const meta = getAuditMeta(procedure);

        if (!meta) {
            if (!readPrefix.test(name)) untagged.push(name);

            return;
        }

        // SAFETY: the app router holds procedures, not bare contracts.
        const inputs = declaredFields((procedure as AnyProcedure)["~orpc"].inputSchemas);

        for (const key of meta.details)
            if (!inputs.includes(key)) unknownDetails.push(`${name}: ${key}`);
    });

    it("covers every procedure that changes something", () => {
        expect(untagged.filter((name) => !unaudited.includes(name))).toEqual([]);
    });

    it("only keeps details the input has", () => {
        expect(unknownDetails).toEqual([]);
    });

    it("audits credential-revealing get procedures", () => {
        expect(getAuditMeta(appRouter.cluster.getMonitoringComponents)).toMatchObject({
            action: "cluster.reveal_monitoring",
            target: "cluster",
        });
    });
});

describe("audit log (PostgreSQL)", () => {
    const databaseName = `clowder_audit_test_${randomUUID().replaceAll("-", "")}`;
    const baseURL = "http://localhost:5173";
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let auth: ReturnType<typeof createAuth>;

    type Person = { context: Context; headers: Headers; organizationId: string; email: string };

    let owner: Person;
    let stranger: Person;

    async function post(path: string, body: Record<string, string>, headers = new Headers()) {
        const sent = new Headers(headers);
        sent.set("origin", baseURL);
        sent.set("content-type", "application/json");
        sent.set(CLIENT_IP_HEADER, "203.0.113.7");

        return auth.handler(
            new Request(`${baseURL}/api/auth${path}`, {
                method: "POST",
                headers: sent,
                body: JSON.stringify(body),
            }),
        );
    }

    function cookies(response: Response) {
        return new Headers({
            cookie: response.headers
                .getSetCookie()
                .map((value) => value.split(";")[0])
                .join("; "),
        });
    }

    async function signUp(name: string): Promise<Person> {
        const email = `${name}@example.test`;

        const signedUp = cookies(
            await post("/sign-up/email", { name, email, password: "test-password-long-enough" }),
        );

        const created = await post("/organization/create", { name, slug: name }, signedUp);
        const headers = cookies(created);
        const session = await auth.api.getSession({ headers });
        const [organization] = await listUserOrganizations(db, session!.user.id);

        return {
            email,
            headers,
            organizationId: organization!.id,
            context: { db, session, ipAddress: "198.51.100.4" },
        };
    }

    const entries = () => db.select().from(auditLogs).orderBy(asc(auditLogs.id));

    async function seedProject(organizationId: string, name: string) {
        const clusterId = randomUUID();
        const projectId = randomUUID();

        await db
            .insert(clusters)
            .values({ id: clusterId, name: `${name}-cluster`, organizationId });
        await db.insert(projects).values({ id: projectId, name, clusterId });

        return { clusterId, projectId };
    }

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });
        auth = createAuth(
            { APP_URL: baseURL, APP_SECRET: "test-secret-that-is-long-enough-123" },
            db,
        );
        await setSignupsEnabled(db, true);
        owner = await signUp("owner");
        stranger = await signUp("stranger");
    }, 30_000);

    beforeEach(async () => {
        await db.delete(auditLogs);
    });

    afterAll(async () => {
        await db?.$client.end();

        if (admin) await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    it("records who did what from where, and keeps a deleted target's name", async () => {
        const { projectId, clusterId } = await seedProject(owner.organizationId, "shop");

        const created = await call(
            appRouter.projects.createProject,
            { name: "blog", clusterId },
            { context: owner.context },
        );

        await call(
            appRouter.projects.deleteProject,
            { projectId, deleteVolumes: false },
            { context: owner.context },
        );

        expect(await entries()).toMatchObject([
            {
                action: "project.create",
                targetId: v.parse(v.object({ id: v.string() }), created).id,
                targetName: "blog",
                outcome: "success",
            },
            {
                organizationId: owner.organizationId,
                actorType: "user",
                actorId: owner.context.session!.user.id,
                actorEmail: owner.email,
                ipAddress: "198.51.100.4",
                action: "project.delete",
                targetType: "project",
                targetId: projectId,
                targetName: "shop",
                details: { deleteVolumes: false },
                outcome: "success",
                errorCode: null,
            },
        ]);
    });

    it("records API keys by name", async () => {
        const { projectId } = await seedProject(owner.organizationId, "keyed");

        await call(
            appRouter.projects.updateProject,
            { projectId, name: "renamed" },
            {
                context: {
                    db,
                    session: null,
                    apiKey: { id: "key", name: "CI", organizationId: owner.organizationId },
                },
            },
        );

        expect(await entries()).toMatchObject([
            { actorType: "api_key", actorId: "key", actorName: "CI", targetName: "keyed" },
        ]);
    });

    it("records failures without another organization's names", async () => {
        const { projectId } = await seedProject(owner.organizationId, "private");

        await expect(
            call(appRouter.projects.deleteProject, { projectId }, { context: stranger.context }),
        ).rejects.toThrow("Project not found.");

        expect(await entries()).toMatchObject([
            {
                organizationId: stranger.organizationId,
                targetId: projectId,
                targetName: null,
                outcome: "failure",
                errorCode: "NOT_FOUND",
            },
        ]);
    });

    it("never stores inputs, not even rejected ones", async () => {
        await call(
            appRouter.notifications.create,
            {
                name: "alerts",
                events: ["deployment.failed"],
                config: { type: "webhook", url: "https://example.test/s3cret", secret: "s3cret" },
            },
            { context: owner.context },
        );

        await expect(
            call(
                appRouter.resources.updateVariables,
                // An invalid id, so validation rejects the call.
                { projectId: "nope", resourceId: "s".repeat(5000), env: "TOKEN=s3cret" },
                { context: owner.context },
            ),
        ).rejects.toThrow(ORPCError);

        const rows = await entries();
        expect(rows.map((row) => row.outcome)).toEqual(["success", "failure"]);
        expect(rows[0]).toMatchObject({ targetName: "alerts" });
        expect(JSON.stringify(rows)).not.toContain("s3cret");
        expect(JSON.stringify(rows)).not.toContain("ssss");
    });

    it("refuses an action it can't record", async () => {
        const { projectId } = await seedProject(owner.organizationId, "kept");
        await db.$client.query("ALTER TABLE audit_logs RENAME TO audit_logs_away");

        try {
            await expect(
                call(appRouter.projects.deleteProject, { projectId }, { context: owner.context }),
            ).rejects.toThrow();
        } finally {
            await db.$client.query("ALTER TABLE audit_logs_away RENAME TO audit_logs");
        }

        expect(await db.select().from(projects).where(eq(projects.id, projectId))).toHaveLength(1);
    });

    it("records member and API key changes", async () => {
        const key = await call(
            appRouter.apiKeys.create,
            { name: "ci" },
            { context: owner.context },
        );

        const invited = await post(
            "/organization/invite-member",
            { email: stranger.email, role: "member", organizationId: owner.organizationId },
            owner.headers,
        );

        const { id: invitationId } = v.parse(v.object({ id: v.string() }), await invited.json());

        expect(
            (await post("/organization/accept-invitation", { invitationId }, stranger.headers))
                .status,
        ).toBe(200);

        const strangerSession = await auth.api.getSession({ headers: stranger.headers });

        const strangerInOwnerOrg: Context = {
            db,
            ipAddress: "198.51.100.5",
            session: {
                ...strangerSession!,
                session: {
                    ...strangerSession!.session,
                    activeOrganizationId: owner.organizationId,
                },
            },
        };

        // Joining grants everything a member could always do.
        await expect(
            call(appRouter.projects.listProjects, undefined, { context: strangerInOwnerOrg }),
        ).resolves.toBeDefined();

        // A plain member may not delete keys; the attempt still shows.
        await expect(
            call(appRouter.apiKeys.delete, { keyId: key.id }, { context: strangerInOwnerOrg }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await call(appRouter.apiKeys.delete, { keyId: key.id }, { context: owner.context });

        expect(
            (
                await post(
                    "/organization/remove-member",
                    { memberIdOrEmail: stranger.email, organizationId: owner.organizationId },
                    owner.headers,
                )
            ).status,
        ).toBe(200);

        const rows = await entries();

        expect(
            rows.map((row) => [row.actorEmail, row.action, row.targetName, row.outcome]),
        ).toEqual([
            [owner.email, "api_key.create", "ci", "success"],
            [owner.email, "invitation.create", stranger.email, "success"],
            [stranger.email, "invitation.accept", stranger.email, "success"],
            [stranger.email, "api_key.delete", "ci", "failure"],
            [owner.email, "api_key.delete", "ci", "success"],
            [owner.email, "member.remove", stranger.email, "success"],
        ]);
        expect(rows[0]).toMatchObject({ targetId: key.id, ipAddress: "198.51.100.4" });
        expect(rows[1]).toMatchObject({ targetId: invitationId, details: { role: "member" } });
        expect(JSON.stringify(rows)).not.toContain(key.key);
        expect(rows.every((row) => row.organizationId === owner.organizationId)).toBe(true);
    });

    it("records a call once, however many middlewares it goes through", async () => {
        const { projectId } = await seedProject(owner.organizationId, "once");
        const resourceId = randomUUID();

        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "api",
            draftSpec: "services:\n  api:\n    image: nginx\n",
        });

        await call(
            appRouter.resources.addConfig,
            { projectId, resourceId, config: "app", service: "api", target: "/etc/app" },
            { context: owner.context },
        ).catch(() => {});

        expect(await entries()).toHaveLength(1);

        // Nothing runs, so no shell opens, and the entry says so.
        await expect(
            call(
                appRouter.terminal.open,
                { projectId, resourceId, cols: 80, rows: 24 },
                { context: owner.context },
            ),
        ).rejects.toThrow();

        expect((await entries()).slice(1)).toMatchObject([
            { action: "resource.open_terminal", outcome: "failure" },
        ]);
    });

    it("only reads fields the procedure declares", async () => {
        const { projectId } = await seedProject(owner.organizationId, "batch");
        const [discarded, untouched] = [randomUUID(), randomUUID()];

        await db.insert(resources).values(
            [discarded, untouched].map((id) => ({
                id,
                projectId,
                environmentId: projectId,
                name: id === discarded ? "discarded" : "untouched",
                spec: "services: {}",
            })),
        );

        const input = { projectId, resourceIds: [discarded], resourceId: untouched };

        await call(appRouter.resources.discardChanges, input, { context: owner.context });

        expect(await entries()).toMatchObject([{ targetId: discarded, targetName: "discarded" }]);
    });

    it("shows a move in both projects", async () => {
        const { projectId, clusterId } = await seedProject(owner.organizationId, "from");
        const toProjectId = randomUUID();
        const resourceId = randomUUID();
        await db.insert(projects).values({ id: toProjectId, name: "to", clusterId });

        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "mover",
            draftSpec: "services:\n  web:\n    image: nginx\n",
        });

        await call(
            appRouter.resources.moveResource,
            { projectId, resourceId, toProjectId },
            { context: owner.context },
        );

        for (const [id, open] of [
            [projectId, false],
            [toProjectId, true],
        ] as const)
            expect(
                (
                    await call(
                        appRouter.projects.listActivity,
                        { projectId: id },
                        { context: owner.context },
                    )
                ).events,
            ).toMatchObject([{ action: "resource.move", target: { name: "mover", open } }]);
    });

    it("survives strings Postgres can't store", async () => {
        const { projectId } = await seedProject(owner.organizationId, "odd");

        await call(
            appRouter.projects.updateProject,
            { projectId, name: `${"a".repeat(99)}` },
            { context: owner.context },
        );

        await expect(
            call(
                appRouter.environments.createEnvironment,
                { projectId, name: `\0${"a".repeat(198)}😀` },
                { context: owner.context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        expect(await entries()).toHaveLength(2);
    });

    it("ignores fields an endpoint doesn't read, so none can hide or misplace its entry", async () => {
        const guest = await signUp("guest");

        const invited = await post(
            "/organization/invite-member",
            { email: guest.email, role: "member", organizationId: owner.organizationId },
            owner.headers,
        );

        expect(invited.status).toBe(200);
        await db.delete(auditLogs);

        const own = { organizationId: guest.organizationId };

        for (const [path, body] of [
            [
                "/organization/invite-member",
                {
                    organizationId: "",
                    email: "a@example.test",
                    role: "member",
                    invitationId: "nope",
                },
            ],
        ] as const)
            expect((await post(path, body, guest.headers)).status).toBe(200);

        expect(await entries()).toMatchObject([
            { ...own, action: "invitation.create", targetName: "a@example.test" },
        ]);
    });

    it("keeps outsiders from writing to an organization's log", async () => {
        await post(
            "/organization/update",
            { organizationId: owner.organizationId },
            stranger.headers,
        );

        expect(await entries()).toEqual([]);
    });

    it("pages and filters for owners only", async () => {
        const entry = (action: "project.update" | "project.delete", organizationId: string) => ({
            organizationId,
            actorType: "user" as const,
            actorId: "someone",
            action,
            targetType: "project" as const,
        });

        await db
            .insert(auditLogs)
            .values([
                ...Array.from({ length: 60 }, () => entry("project.update", owner.organizationId)),
                entry("project.delete", owner.organizationId),
                entry("project.delete", stranger.organizationId),
            ]);

        const list = (input: { cursor?: number; action?: AuditAction; actorId?: string }) =>
            call(appRouter.audit.list, input, { context: owner.context });

        const first = await list({});
        const second = await list({ cursor: first.nextCursor! });
        expect(first.entries).toHaveLength(50);
        expect(second.entries).toHaveLength(11);
        expect(second.nextCursor).toBeNull();
        expect((await list({ action: "project.delete" })).entries).toHaveLength(1);
        expect((await list({ actorId: "nobody" })).entries).toHaveLength(0);

        await expect(
            call(
                appRouter.audit.list,
                {},
                {
                    context: {
                        db,
                        session: null,
                        apiKey: { id: "key", name: "CI", organizationId: owner.organizationId },
                    },
                },
            ),
        ).rejects.toThrow("signed-in user");

        await db.$client.query("UPDATE member SET role = 'admin' WHERE organization_id = $1", [
            owner.organizationId,
        ]);

        try {
            await expect(list({})).rejects.toThrow("Only owners");
        } finally {
            await db.$client.query("UPDATE member SET role = 'owner' WHERE organization_id = $1", [
                owner.organizationId,
            ]);
        }
    });

    it("shows a project's members its deployments and changes, paged without gaps", async () => {
        const { projectId, clusterId } = await seedProject(owner.organizationId, "feed");
        const resourceId = randomUUID();

        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "api",
            draftSpec: "services: {}",
        });

        const at = new Date("2026-12-01T10:00:00Z");

        // Everything at one instant, so only ids order the pages.
        await db.insert(deployments).values(
            Array.from({ length: 35 }, () => ({
                id: randomUUID(),
                jobId: randomUUID(),
                clusterId,
                resourceId,
                name: "DeployResource",
                status: "ready",
                createdAt: at,
                finishedAt: at,
            })),
        );

        const entry = {
            organizationId: owner.organizationId,
            projectId,
            actorType: "user" as const,
            actorId: owner.context.session!.user.id,
            targetType: "resource" as const,
            targetId: resourceId,
            outcome: "success" as const,
            createdAt: at,
            ipAddress: "198.51.100.4",
        };

        await db.insert(auditLogs).values([
            ...Array.from({ length: 35 }, () => ({
                ...entry,
                action: "resource.update_variables" as const,
            })),
            // None of these belong in what every member sees.
            { ...entry, action: "resource.open_terminal" },
            { ...entry, action: "resource.update_spec", outcome: "failure" },
            { ...entry, action: "resource.update_spec", organizationId: stranger.organizationId },
        ]);

        const list = (
            input: {
                cursor?: { at: string; id: string };
                kind?: "changed" | "removed";
                resourceId?: string;
            },
            context = owner.context,
        ) => call(appRouter.projects.listActivity, { projectId, ...input }, { context });

        const seen = [];
        let cursor: { at: string; id: string } | undefined;

        do {
            const page = await list({ cursor });
            seen.push(...page.events);
            cursor = page.nextCursor ?? undefined;
        } while (cursor);

        expect(seen).toHaveLength(70);
        expect(new Set(seen.map((event) => event.id)).size).toBe(70);
        expect(JSON.stringify(seen)).not.toContain("198.51.100.4");
        expect(JSON.stringify(seen)).not.toContain(owner.email);

        const [change] = (await list({ kind: "changed", resourceId })).events;

        expect(change).toMatchObject({
            kind: "changed",
            action: "resource.update_variables",
            target: { id: resourceId, name: "api", open: true },
            actor: { type: "user", name: "owner" },
        });
        expect((await list({ kind: "removed" })).events).toEqual([]);
        await expect(list({}, stranger.context)).rejects.toThrow("Project not found.");
    });

    it("starts a new project's feed with its creation", async () => {
        const { clusterId } = await seedProject(owner.organizationId, "feed-host");

        const project = await call(
            appRouter.projects.createProject,
            { name: "fresh", clusterId },
            { context: owner.context },
        );

        const { events } = await call(
            appRouter.projects.listActivity,
            { projectId: project.id },
            { context: owner.context },
        );

        expect(events).toMatchObject([
            { kind: "created", action: "project.create", target: { name: "fresh", open: false } },
        ]);
    });

    it("deletes entries after a year", async () => {
        const day = 86_400_000;

        const entry = (age: number) => ({
            organizationId: owner.organizationId,
            actorType: "user" as const,
            actorId: "someone",
            action: "project.update" as const,
            targetType: "project" as const,
            createdAt: new Date(Date.now() - age * day),
        });

        await db.insert(auditLogs).values([entry(364), entry(366)]);
        await deleteExpiredAuditLogs(db);
        expect(await entries()).toHaveLength(1);
    });
});
