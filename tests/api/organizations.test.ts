import * as v from "valibot";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "@clowder/db";
import { createAuth } from "../../packages/auth/src";
import { call } from "@orpc/server";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { listUserOrganizations } from "@clowder/db/organizations";
import { getSignupsEnabled, setSignupsEnabled } from "@clowder/db/settings";

describe("organization authentication (PostgreSQL)", () => {
    const databaseName = `clowder_auth_test_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let auth: ReturnType<typeof createAuth>;
    const baseURL = "http://localhost:5173";
    const password = "test-password-long-enough";
    let first: { userId: string; organizationId: string; cookie: string };
    let second: typeof first;

    async function request(
        path: string,
        body?: Record<string, string | number | string[]>,
        cookie?: string,
    ) {
        const headers = new Headers({ origin: baseURL });

        if (body) headers.set("content-type", "application/json");

        if (cookie) headers.set("cookie", cookie);

        return auth.handler(
            new Request(`${baseURL}/api/auth${path}`, {
                method: body ? "POST" : "GET",
                headers,
                body: body ? JSON.stringify(body) : undefined,
            }),
        );
    }

    async function signup(email: string) {
        const response = await request("/sign-up/email", {
            name: "Same Name",
            email,
            password,
        });

        expect(response.status).toBe(200);

        const body = v.parse(
            v.object({ user: v.object({ id: v.string() }) }),
            await response.json(),
        );

        // Sign-up no longer provisions an organization; the app sends the user to /setup.
        expect(await listUserOrganizations(db, body.user.id)).toHaveLength(0);

        const created = await request(
            "/organization/create",
            { name: "Same Name's workspace", slug: `org-${randomUUID()}` },
            response.headers
                .getSetCookie()
                .map((value) => value.split(";")[0])
                .join("; "),
        );

        expect(created.status).toBe(200);

        // Creating reissues the session cookie with the new active organization.
        const cookie = created.headers
            .getSetCookie()
            .map((value) => value.split(";")[0])
            .join("; ");

        const organizations = await listUserOrganizations(db, body.user.id);
        expect(organizations).toHaveLength(1);
        expect(organizations[0]!.role).toBe("owner");
        const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
        expect(session?.session.activeOrganizationId).toBe(organizations[0]!.id);

        return { userId: body.user.id, organizationId: organizations[0]!.id, cookie };
    }

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        auth = createAuth(
            {
                APP_URL: baseURL,
                APP_SECRET: "integration-test-secret-at-least-32-characters",
            },
            db,
        );
        // Sign-ups start closed; these tests register users freely.
        expect(await getSignupsEnabled(db)).toBe(false);
        await setSignupsEnabled(db, true);
    }, 30000);

    afterAll(async () => {
        await db?.$client.end();

        if (admin) {
            await admin.$client.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
            await admin.$client.end();
        }
    });

    it("blocks signup immediately when disabled, preserves login, and can reopen signup", async () => {
        expect(await getSignupsEnabled(db)).toBe(true);
        await signup("signup-setting-existing@example.com");
        await setSignupsEnabled(db, false);

        try {
            expect(await getSignupsEnabled(db)).toBe(false);

            const blocked = await request("/sign-up/email", {
                name: "Blocked",
                email: "signup-setting-blocked@example.com",
                password,
            });

            expect(blocked.status).toBe(403);
            expect(await blocked.json()).toMatchObject({ message: "User signups are disabled." });
            expect(
                (
                    await db.$client.query('SELECT id FROM "user" WHERE email = $1', [
                        "signup-setting-blocked@example.com",
                    ])
                ).rows,
            ).toHaveLength(0);

            const login = await request("/sign-in/email", {
                email: "signup-setting-existing@example.com",
                password,
            });

            expect(login.status).toBe(200);
        } finally {
            await setSignupsEnabled(db, true);
        }

        await signup("signup-setting-blocked@example.com");
        await db.$client.query(
            `DELETE FROM organization WHERE id IN (SELECT organization_id FROM member WHERE user_id IN (SELECT id FROM "user" WHERE email LIKE 'signup-setting-%'))`,
        );
        await db.$client.query(`DELETE FROM "user" WHERE email LIKE 'signup-setting-%'`);
    });

    it("creates distinct owned organizations and active sessions for same-name users", async () => {
        first = await signup("first@example.test");
        second = await signup("second@example.test");
        expect(first.organizationId).not.toBe(second.organizationId);
    });

    it("admits a closed signup only with the pending invitation for that email", async () => {
        async function invite(email: string, expiresAt = new Date(Date.now() + 60_000)) {
            const id = randomUUID();

            await db.$client.query(
                `INSERT INTO invitation (id, organization_id, email, role, status, expires_at, inviter_id) VALUES ($1, $2, $3, 'member', 'pending', $4, $5)`,
                [id, first.organizationId, email, expiresAt.toISOString(), first.userId],
            );

            return id;
        }

        const email = "invited@example.test";
        const invitationId = await invite("Invited@Example.test");
        const otherId = await invite("someone-else@example.test");
        const expiredId = await invite("expired@example.test", new Date(Date.now() - 60_000));
        const account = { name: "Invited", email, password };
        await setSignupsEnabled(db, false);

        try {
            for (const body of [
                account,
                { ...account, invitationId: randomUUID() },
                { ...account, invitationId: otherId },
                { ...account, invitationId: expiredId, email: "expired@example.test" },
                { ...account, invitationId: 1 },
                { ...account, invitationId: [invitationId] },
                { ...account, invitationId: "\u0000" },
                { ...account, invitationId, email: 1 },
            ]) {
                const refused = await request("/sign-up/email", body);

                expect(refused.status, JSON.stringify(body)).toBe(403);
            }

            const accepted = await request("/sign-up/email", { ...account, invitationId });

            expect(accepted.status).toBe(200);
        } finally {
            await setSignupsEnabled(db, true);
        }
    });

    it("shows invitations, whose ids admit a signup, only to owners", async () => {
        const memberId = randomUUID();
        const invitationId = randomUUID();
        const { organizationId } = first;

        await db.$client.query(
            `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'member', now())`,
            [memberId, organizationId, second.userId],
        );
        await db.$client.query(
            `INSERT INTO invitation (id, organization_id, email, role, status, expires_at, inviter_id) VALUES ($1, $2, 'secret@example.test', 'member', 'pending', now() + interval '1 hour', $3)`,
            [invitationId, organizationId, first.userId],
        );

        try {
            for (const path of ["list-invitations", "get-full-organization"]) {
                const url = `/organization/${path}?organizationId=${organizationId}`;
                const owner = await request(url, undefined, first.cookie);

                expect(owner.status).toBe(200);
                expect(await owner.text()).toContain(invitationId);

                for (const role of ["member", "admin"]) {
                    await db.$client.query("UPDATE member SET role = $2 WHERE id = $1", [
                        memberId,
                        role,
                    ]);

                    const other = await request(url, undefined, second.cookie);

                    expect(other.status).toBe(path === "list-invitations" ? 403 : 200);
                    expect(await other.text()).not.toContain(invitationId);
                }
            }
        } finally {
            await db.$client.query("DELETE FROM member WHERE id = $1", [memberId]);
            await db.$client.query("DELETE FROM invitation WHERE id = $1", [invitationId]);
        }
    });

    it("lets only owners invite and remove members", async () => {
        const memberId = randomUUID();
        const { organizationId } = first;

        const invitation = {
            organizationId,
            email: "by-admin@example.test",
            role: "admin",
        };

        await db.$client.query(
            `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'admin', now())`,
            [memberId, organizationId, second.userId],
        );

        try {
            // Better Auth answers a refused removal with 401.
            for (const [path, status, body] of [
                ["invite-member", 403, invitation],
                ["remove-member", 401, { organizationId, memberIdOrEmail: memberId }],
                ["update-member-role", 403, { organizationId, memberId, role: "member" }],
            ] as const) {
                const refused = await request(`/organization/${path}`, body, second.cookie);

                expect(refused.status, path).toBe(status);
            }

            const invited = await request("/organization/invite-member", invitation, first.cookie);

            expect(invited.status).toBe(200);

            const removed = await request(
                "/organization/remove-member",
                { organizationId, memberIdOrEmail: memberId },
                first.cookie,
            );

            expect(removed.status).toBe(200);
        } finally {
            await db.$client.query("DELETE FROM member WHERE id = $1", [memberId]);
            await db.$client.query("DELETE FROM invitation WHERE email = $1", [invitation.email]);
        }
    });

    it("lists every member of an organization with more than 100", async () => {
        const { organizationId } = first;

        await db.$client.query(
            `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) SELECT 'crowd-' || n, 'Crowd', 'crowd-' || n || '@example.test', false, now(), now() FROM generate_series(1, 120) n`,
        );
        await db.$client.query(
            `INSERT INTO member (id, organization_id, user_id, role, created_at) SELECT id, $1, id, 'member', now() FROM "user" WHERE id LIKE 'crowd-%'`,
            [organizationId],
        );

        try {
            const response = await request(
                `/organization/list-members?organizationId=${organizationId}`,
                undefined,
                first.cookie,
            );

            const { members } = v.parse(
                v.object({ members: v.array(v.object({ id: v.string() })) }),
                await response.json(),
            );

            expect(members).toHaveLength(121);
        } finally {
            await db.$client.query(`DELETE FROM "user" WHERE id LIKE 'crowd-%'`);
        }
    });

    it("rejects duplicate signup without creating another organization", async () => {
        await request("/sign-up/email", {
            name: "Same Name",
            email: "first@example.test",
            password,
        });
        expect(await listUserOrganizations(db, first.userId)).toHaveLength(1);
    });

    it("logs in with an active organization and rejects incorrect credentials", async () => {
        const bad = await request("/sign-in/email", {
            email: "first@example.test",
            password: "incorrect-password",
        });

        expect(bad.status).toBe(401);
        const good = await request("/sign-in/email", { email: "first@example.test", password });
        expect(good.status).toBe(200);
        expect(await listUserOrganizations(db, first.userId)).toHaveLength(1);

        const cookie = good.headers
            .getSetCookie()
            .map((value) => value.split(";")[0])
            .join("; ");

        const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
        expect(session?.session.activeOrganizationId).toBe(first.organizationId);
    });

    it("denies switching to another user's organization", async () => {
        const response = await request(
            "/organization/set-active",
            { organizationId: second.organizationId },
            first.cookie,
        );

        expect(response.ok).toBe(false);

        const restored = await request(
            "/organization/set-active",
            { organizationId: first.organizationId },
            first.cookie,
        );

        expect(restored.ok).toBe(true);
    });

    it("scopes cluster access and rejects forged organization and unauthenticated access", async () => {
        for (const user of [first, second]) {
            await db.$client.query(
                `INSERT INTO clusters (id, name, organization_id, created_at, updated_at, sidecar_url, sidecar_token) VALUES ($1, $2, $3, now(), now(), 'http://sidecar.invalid', 'secret')`,
                [randomUUID(), user.userId, user.organizationId],
            );
        }

        const session = await auth.api.getSession({
            headers: new Headers({ cookie: first.cookie }),
        });

        const result = await call(clusterRouter.listClusters, undefined, {
            context: { db, session },
        });

        expect(result.items).toHaveLength(1);
        expect(result.items[0]!.organizationId).toBe(first.organizationId);
        expect(result.items[0]).not.toHaveProperty("sidecarToken");
        expect(result.total).toBe(1);
        await expect(
            call(clusterRouter.listClusters, undefined, {
                context: { db, session: null },
            }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        await expect(
            call(clusterRouter.listClusters, undefined, {
                context: {
                    db,
                    session: {
                        ...session!,
                        session: {
                            ...session!.session,
                            activeOrganizationId: second.organizationId,
                        },
                    },
                },
            }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("creates additional organizations, switches to them, and invalidates logout sessions", async () => {
        const response = await request(
            "/organization/create",
            { name: "Another workspace", slug: "another-workspace" },
            first.cookie,
        );

        expect(response.status).toBe(200);
        const organization = v.parse(v.object({ id: v.string() }), await response.json());

        // The browser keeps the cookies reissued by create, including the session cache.
        const cookie = response.headers
            .getSetCookie()
            .map((value) => value.split(";")[0])
            .join("; ");

        const session = await auth.api.getSession({ headers: new Headers({ cookie }) });

        expect(session?.session.activeOrganizationId).toBe(organization.id);

        const switched = await request(
            "/organization/set-active",
            { organizationId: first.organizationId },
            cookie,
        );

        expect(switched.ok).toBe(true);
        const logout = await request("/sign-out", {}, cookie);
        expect(logout.ok).toBe(true);
        // Sign-out expires the cached session cookie in the browser. A replayed copy stays valid
        // until the cookie cache maxAge, so the live session is what must be gone.
        expect(logout.headers.getSetCookie()).toContainEqual(
            expect.stringMatching(/session_data=;.*Max-Age=0/u),
        );
        expect(
            await auth.api.getSession({
                headers: new Headers({ cookie }),
                query: { disableCookieCache: true },
            }),
        ).toBeNull();
    });

    it("rejects a real authenticated session after its organization membership is revoked", async () => {
        const user = await signup("revoked@example.test");
        const headers = new Headers({ cookie: user.cookie });
        const session = await auth.api.getSession({ headers });

        expect(session?.session.activeOrganizationId).toBe(user.organizationId);
        await expect(
            call(clusterRouter.listClusters, undefined, { context: { db, session } }),
        ).resolves.toMatchObject({ items: [], total: 0 });

        const deleted = await db.$client.query(
            "DELETE FROM member WHERE user_id = $1 AND organization_id = $2",
            [user.userId, user.organizationId],
        );

        expect(deleted.rowCount).toBe(1);
        const staleSession = await auth.api.getSession({ headers });

        expect(staleSession?.user.id).toBe(user.userId);
        expect(staleSession?.session.activeOrganizationId).toBe(user.organizationId);
        await expect(
            call(clusterRouter.listClusters, undefined, {
                context: { db, session: staleSession },
            }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
});
