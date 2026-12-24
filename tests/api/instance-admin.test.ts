import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { organization, user } from "@clowder/db/schema/auth";
import { auditLogs, clusters, deployments, projects, resources } from "@clowder/db/schema/index";
import { setSignupsEnabled } from "@clowder/db/settings";
import { and, desc, eq, isNull } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createAuth } from "../../packages/auth/src";
import { appRouter } from "../../packages/api/src/routers";
import { dropTestDatabase } from "../database";

type JsonObject = { [key: string]: string | boolean | string[] | JsonObject };

const password = "test-password-long-enough";

describe("instance admin (PostgreSQL)", () => {
    const databaseName = `clowder_instance_admin_${randomUUID().replaceAll("-", "")}`;
    const baseURL = "http://localhost:5173";
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let auth: ReturnType<typeof createAuth>;
    let boss: Awaited<ReturnType<typeof signUp>>;

    function post(path: string, body: JsonObject, headers = new Headers()) {
        const sent = new Headers(headers);
        sent.set("origin", baseURL);
        sent.set("content-type", "application/json");

        return auth.handler(
            new Request(`${baseURL}/api/auth${path}`, {
                method: "POST",
                headers: sent,
                body: JSON.stringify(body),
            }),
        );
    }

    const signIn = (email: string, secret = password) =>
        post("/sign-in/email", { email, password: secret });

    async function signUp(name: string) {
        const email = `${name}@example.test`;
        const response = await post("/sign-up/email", { name, email, password });

        const headers = new Headers({
            cookie: response.headers
                .getSetCookie()
                .map((value) => value.split(";")[0])
                .join("; "),
        });

        const session = await auth.api.getSession({ headers });

        return { id: session!.user.id, email, headers, context: { db, session } };
    }

    async function createOrganization(owner: { id: string }, name: string) {
        const id = randomUUID();
        await db
            .insert(organization)
            .values({ id, name, slug: `${name}-${id}`, createdAt: new Date() });
        await join(owner, id, "owner");

        return id;
    }

    const join = (person: { id: string }, organizationId: string, role: string) =>
        db.$client.query(
            `INSERT INTO member (id, organization_id, user_id, role, created_at)
             VALUES ($1, $2, $3, $4, now())`,
            [randomUUID(), organizationId, person.id, role],
        );

    const exists = async (person: { id: string }) =>
        (await db.$count(user, eq(user.id, person.id))) === 1;

    const organizationExists = async (id: string) =>
        (await db.$count(organization, eq(organization.id, id))) === 1;

    async function lastEntry() {
        const [entry] = await db
            .select()
            .from(auditLogs)
            .where(isNull(auditLogs.organizationId))
            .orderBy(desc(auditLogs.id))
            .limit(1);

        return entry;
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
        boss = await signUp("boss");
        // The role is claimed right after sign-up, so read it again.
        boss.context.session = await auth.api.getSession({ headers: boss.headers });
    }, 30_000);

    afterAll(async () => {
        await db?.$client.end();

        if (admin) await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    it("keeps everyone else out", async () => {
        const someone = await signUp("someone");

        await expect(
            call(appRouter.admin.listUsers, { limit: 25, offset: 0 }, { context: someone.context }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        await expect(
            call(appRouter.admin.overview, undefined, {
                context: {
                    db,
                    session: null,
                    apiKey: { id: "key", name: null, organizationId: "any" },
                },
            }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

        const refused = await post(
            "/admin/set-role",
            { userId: someone.id, role: "admin" },
            someone.headers,
        );

        expect(refused.status).toBe(403);
    });

    it.each([
        ["/admin/set-role", { role: "user" }],
        ["/admin/update-user", { data: { role: "user" } }],
        ["/admin/update-user", { role: "admin", data: { role: "user" } }],
        ["/admin/set-role", { role: " admin" }],
        ["/admin/set-role", { role: ["admin", "user"] }],
        ["/admin/update-user", { data: { banned: "true" } }],
        ["/admin/ban-user", {}],
        ["/admin/update-user", { data: { banned: true } }],
        ["/admin/remove-user", {}],
    ])("never lets an admin lock themselves out with %s %j", async (path, body) => {
        // Better Auth coerces a list to a string, so it must not slip past the guard either.
        for (const userId of [boss.id, [boss.id]]) {
            const response = await post(path, { userId, ...body }, boss.headers);

            expect(response.status).toBe(400);
        }

        const [row] = await db.select().from(user).where(eq(user.id, boss.id));

        expect(row).toMatchObject({ role: "admin" });
        expect(row?.banned).not.toBe(true);
    });

    it("sets a password, which is recorded without it", async () => {
        const person = await signUp("forgetful");

        const response = await post(
            "/admin/set-user-password",
            { userId: person.id, newPassword: "a-brand-new-password" },
            boss.headers,
        );

        expect(response.status).toBe(200);
        expect((await signIn(person.email)).status).toBe(401);
        expect((await signIn(person.email, "a-brand-new-password")).status).toBe(200);

        const entry = await lastEntry();

        expect(entry).toMatchObject({
            action: "user.set_password",
            actorEmail: boss.email,
            targetId: person.id,
            targetName: person.email,
            outcome: "success",
        });
        expect(JSON.stringify(entry)).not.toContain("a-brand-new-password");
    });

    it("records the right person and outcome, whatever else a call carries", async () => {
        const victim = await signUp("victim");

        await post(
            "/admin/create-user",
            { userId: victim.id, email: "made@example.test", name: "Made", password },
            boss.headers,
        );
        expect(await lastEntry()).toMatchObject({
            action: "user.create",
            targetId: null,
            targetName: "made@example.test",
        });

        const invalid = await post(
            "/admin/set-user-password",
            { userId: victim.id, newPassword: "" },
            boss.headers,
        );

        expect(invalid.status).toBe(400);
        expect(await lastEntry()).toMatchObject({
            action: "user.set_password",
            outcome: "failure",
        });

        const sessionToken = victim.context.session!.session.token;
        await post("/admin/revoke-user-session", { sessionToken }, boss.headers);

        const entry = await lastEntry();

        expect(entry).toMatchObject({ action: "user.sign_out", targetName: victim.email });
        expect(JSON.stringify(entry)).not.toContain(sessionToken);
    });

    it("bans and unbans", async () => {
        const person = await signUp("troll");
        await post("/admin/ban-user", { userId: person.id }, boss.headers);

        expect(await auth.api.getSession({ headers: person.headers })).toBeNull();
        expect((await signIn(person.email)).status).toBe(403);

        const banned = await call(
            appRouter.admin.listUsers,
            { filter: "banned", limit: 25, offset: 0 },
            { context: boss.context },
        );

        expect(banned.items.map(({ email }) => email)).toEqual([person.email]);

        await post("/admin/unban-user", { userId: person.id }, boss.headers);
        expect((await signIn(person.email)).status).toBe(200);
    });

    it("deletes a user with the empty organizations only they belong to", async () => {
        const person = await signUp("leaver");
        const own = await createOrganization(person, "own");
        const shared = await createOrganization(boss, "shared");
        await join(person, shared, "member");

        const response = await post("/admin/remove-user", { userId: person.id }, boss.headers);

        expect(response.status).toBe(200);
        expect(await exists(person)).toBe(false);
        expect(await organizationExists(own)).toBe(false);
        expect(await organizationExists(shared)).toBe(true);
        expect(await lastEntry()).toMatchObject({
            action: "user.delete",
            targetName: person.email,
            outcome: "success",
        });
    });

    it("refuses to delete the only owner of an organization in use", async () => {
        const person = await signUp("keyholder");
        const other = await signUp("colleague");
        const team = await createOrganization(person, "team");
        await join(other, team, "member");

        const stranded = await post("/admin/remove-user", { userId: person.id }, boss.headers);

        expect(stranded.status).toBe(400);
        expect(await stranded.text()).toContain("only owner of team");

        expect(await lastEntry()).toMatchObject({ action: "user.delete", outcome: "failure" });

        const solo = await createOrganization(other, "solo");
        await db.insert(clusters).values({ id: randomUUID(), name: "prod", organizationId: solo });

        const running = await post("/admin/remove-user", { userId: other.id }, boss.headers);

        expect(running.status).toBe(400);
        expect(await exists(person)).toBe(true);
        expect(await exists(other)).toBe(true);
        expect(await organizationExists(solo)).toBe(true);
    });

    it("touches nothing when the id only resembles a user's", async () => {
        const person = await signUp("lookalike");
        const own = await createOrganization(person, "kept");

        const response = await post(
            "/admin/remove-user",
            { userId: `${person.id}\0` },
            boss.headers,
        );

        expect(response.ok).toBe(false);
        expect(await exists(person)).toBe(true);
        expect(await organizationExists(own)).toBe(true);

        // Postgres refuses the id, so the call crashes before it can report an outcome.
        expect(await lastEntry()).toMatchObject({ targetId: null, outcome: "started" });
        await db.delete(auditLogs).where(eq(auditLogs.outcome, "started"));
    });

    it("keeps an owner when both are deleted at once", async () => {
        for (let round = 0; round < 5; round++) {
            const owners = [await signUp(`left-${round}`), await signUp(`right-${round}`)];
            const shared = await createOrganization(owners[0]!, "pair");
            await join(owners[1]!, shared, "owner");
            await join(boss, shared, "member");

            const responses = await Promise.all(
                owners.map(({ id }) => post("/admin/remove-user", { userId: id }, boss.headers)),
            );

            expect(responses.map(({ status }) => status).sort()).toEqual([200, 400]);
            expect((await Promise.all(owners.map(exists))).filter(Boolean)).toHaveLength(1);
        }
    });

    it("lists users and organizations with their counts, taking wildcards literally", async () => {
        const person = await signUp("per_cent");
        const id = await createOrganization(person, "counted");
        const clusterId = randomUUID();
        const projectId = randomUUID();
        await db.insert(clusters).values({ id: clusterId, name: "c", organizationId: id });
        await db.insert(projects).values({ id: projectId, name: "p", clusterId });
        await db.insert(resources).values({
            id: randomUUID(),
            name: "r",
            projectId,
            environmentId: projectId,
        });

        const users = await call(
            appRouter.admin.listUsers,
            { q: "_", limit: 25, offset: 0 },
            { context: boss.context },
        );

        expect(users).toMatchObject({
            total: 1,
            items: [
                {
                    email: person.email,
                    isAdmin: false,
                    organizations: ["counted"],
                    lastSeenAt: expect.any(Date),
                },
            ],
        });

        const organizations = await call(
            appRouter.admin.listOrganizations,
            { q: "counted", limit: 25, offset: 0 },
            { context: boss.context },
        );

        expect(organizations.items).toMatchObject([
            { id, owners: [person.email], members: 1, clusters: 1, resources: 1 },
        ]);
    });

    it("reports only trouble nothing newer has replaced", async () => {
        const organizationId = await createOrganization(boss, "ops");
        const clusterId = randomUUID();
        await db.insert(clusters).values({ id: clusterId, name: "ops", organizationId });

        const deployment = (name: string, status: string, minutesAgo: number) => ({
            id: randomUUID(),
            clusterId,
            name,
            status,
            jobId: randomUUID(),
            createdAt: new Date(Date.now() - minutesAgo * 60_000),
        });

        const failed = deployment("InitializeCluster", "failed", 30);
        const stuck = deployment("DeployCaddy", "queued", 20);

        await db.insert(deployments).values([
            deployment("InitializeCluster", "failed", 60),
            failed,
            stuck,
            // Fixed since, just queued, and a server that was given up on.
            deployment("ProvisionCluster", "failed", 50),
            deployment("ProvisionCluster", "ready", 40),
            deployment("ProvisionSandbox", "queued", 1),
            deployment("AddMachine", "failed", 5),
        ]);

        const overview = await call(appRouter.admin.overview, undefined, {
            context: boss.context,
        });

        expect(overview.troubled.map(({ id }) => id)).toEqual([stuck.id, failed.id]);
        // No worker runs here, so nothing has ever scheduled the minutely job.
        expect(overview.workerRunning).toBe(false);
        expect(overview.cache).toBe("unused");
        expect(overview.postgres.version).toMatch(/^18/u);
        expect(overview.postgres.bytes).toBeGreaterThan(0);

        const schedule = (nextRunAt: string) =>
            db.$client.query(
                `INSERT INTO effect_mq_schedules (key, job_name, queue, attempts_max, next_run_at)
                 VALUES ('minutely', 'WatchGitSources', 'git', 1, now() + $1::interval)
                 ON CONFLICT (key) DO UPDATE SET next_run_at = excluded.next_run_at`,
                [nextRunAt],
            );

        const running = async () =>
            (await call(appRouter.admin.overview, undefined, { context: boss.context }))
                .workerRunning;

        await schedule("30 seconds");
        expect(await running()).toBe(true);
        await schedule("-5 minutes");
        expect(await running()).toBe(false);
    });

    it("counts deployments, sign-ups and active people per UTC day", async () => {
        const read = () => call(appRouter.admin.activity, { days: 7 }, { context: boss.context });

        const before = await read();
        const organizationId = await createOrganization(boss, "busy");
        const clusterId = randomUUID();
        await db.insert(clusters).values({ id: clusterId, name: "busy", organizationId });

        const midnight = new Date().setUTCHours(0, 0, 0, 0);
        const day = 86_400_000;

        const deployment = (status: string, createdAt: number) => ({
            id: randomUUID(),
            clusterId,
            name: "DeployResource",
            status,
            jobId: randomUUID(),
            createdAt: new Date(createdAt),
            finishedAt: new Date(createdAt + 42_000),
        });

        await db.insert(deployments).values([
            // The first and last moments of the window's first day, and the moment before it.
            ...Array.from({ length: 9 }, () => deployment("ready", midnight - 6 * day)),
            deployment("failed", midnight - 5 * day - 1),
            deployment("ready", midnight - 6 * day - 1),
            deployment("cancelled", midnight),
        ]);
        await db.insert(user).values({
            id: "early",
            name: "Early",
            email: "early@example.test",
            createdAt: new Date(midnight - 6 * day),
        });

        // "a" and "b" have no account anymore, and still count as active on that day.
        const entry = (actorId: string, actorType: "user" | "api_key") => ({
            organizationId,
            actorId,
            actorType,
            action: "project.create" as const,
            targetType: "project" as const,
            createdAt: new Date(midnight - 6 * day),
        });

        await db
            .insert(auditLogs)
            .values([
                entry("a", "user"),
                entry("a", "user"),
                entry("b", "user"),
                entry("key", "api_key"),
            ]);

        const after = await read();

        expect(after.daily).toHaveLength(7);
        expect(after.daily[0]).toEqual({
            day: new Date(midnight - 6 * day).toISOString().slice(0, 10),
            ready: 9,
            failed: 1,
            signups: 1,
            activePeople: 2,
        });
        expect(after.daily.at(-1)).toEqual(before.daily.at(-1));
        expect(after.busiest[0]).toEqual({
            id: organizationId,
            name: "busy",
            deployments: 10,
            failed: 1,
        });
        expect(after.medianDeployMs).toBe(42_000);
    });

    it("reports clusters whose last check found a problem", async () => {
        const organizationId = await createOrganization(boss, "down");
        const id = randomUUID();
        const at = new Date().toISOString();

        const cluster = (id: string, problem: "unreachable" | null) => ({
            id,
            name: "down",
            organizationId,
            health: { problem, issues: ["secret detail"], at },
        });

        await db.insert(clusters).values([cluster(id, "unreachable"), cluster(randomUUID(), null)]);

        const { troubledClusters } = await call(appRouter.admin.overview, undefined, {
            context: boss.context,
        });

        expect(troubledClusters).toEqual([
            {
                id,
                name: "down",
                problem: "unreachable",
                at,
                organizationId,
                organizationName: "down",
            },
        ]);
    });

    it("records a settings change in the install's own log", async () => {
        await call(
            appRouter.admin.updateSettings,
            { signupsEnabled: false },
            { context: boss.context },
        );

        expect(
            await call(appRouter.admin.getSettings, undefined, { context: boss.context }),
        ).toEqual({ signupsEnabled: false });

        const { entries } = await call(
            appRouter.admin.listAuditLogs,
            {},
            { context: boss.context },
        );

        expect(entries[0]).toMatchObject({
            action: "instance.update_settings",
            details: { signupsEnabled: false },
            outcome: "success",
        });
        expect(
            await db.$count(
                auditLogs,
                and(isNull(auditLogs.organizationId), eq(auditLogs.outcome, "started")),
            ),
        ).toBe(0);
    });
});
