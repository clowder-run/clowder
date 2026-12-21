import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { oidcProviders } from "@clowder/db/schema/index";
import { setSignupsEnabled } from "@clowder/db/settings";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createAuth } from "../../packages/auth/src";
import type { Context } from "../../packages/api/src/context";
import { oidcRouter } from "../../packages/api/src/routers/oidc";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

// A fake IdP: discovery, JWKS and a token endpoint, with ID tokens signed by the test.
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });

const kid = "test-key";

function idToken(issuer: string, audience: string, email: string, nonce: string) {
    const encode = (part: Record<string, string | number | boolean>) =>
        Buffer.from(JSON.stringify(part)).toString("base64url");

    const now = Math.floor(Date.now() / 1000);

    const body = `${encode({ alg: "RS256", typ: "JWT", kid })}.${encode({
        iss: issuer,
        aud: audience,
        sub: `sub-${email}`,
        email,
        email_verified: true,
        name: "SSO User",
        nonce,
        iat: now,
        exp: now + 300,
    })}`;

    return `${body}.${sign("sha256", Buffer.from(body), keys.privateKey).toString("base64url")}`;
}

describe("OIDC single sign-on (PostgreSQL)", () => {
    const databaseName = `clowder_oidc_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let auth: ReturnType<typeof createAuth>;
    let idp: Server;
    let issuer: string;
    let instanceAdmin: Context;
    let owner: Context;
    let adminOrganization: string;
    let otherOrganization: string;

    const codeLogin = { email: "", nonce: "" };

    function sessionContext(userId: string, organizationId: string, role: string) {
        // SAFETY: these procedures read only the session identity, role and active organization.
        return {
            db,
            session: {
                user: { id: userId, role },
                session: { activeOrganizationId: organizationId },
            },
        } as Context;
    }

    const settings = {
        id: randomUUID(),
        name: "Corp SSO",
        clientId: "clowder",
        domains: ["corp.test"],
        enabled: true,
        allowPasswordLogin: false,
        linkAccounts: false,
    };

    beforeAll(async () => {
        // CI sets one too; encrypted columns only encrypt with it.
        process.env.APP_SECRET = "x".repeat(32);
        idp = createServer((request, response) => {
            response.setHeader("content-type", "application/json");

            // Any code is good: the token endpoint answers for whoever the test is signing in.
            if (request.url === "/token") {
                response.end(
                    JSON.stringify({
                        access_token: "access",
                        token_type: "Bearer",
                        expires_in: 300,
                        id_token: idToken(issuer, "clowder", codeLogin.email, codeLogin.nonce),
                    }),
                );

                return;
            }

            response.end(
                JSON.stringify(
                    request.url === "/jwks"
                        ? {
                              keys: [
                                  {
                                      ...keys.publicKey.export({ format: "jwk" }),
                                      kid,
                                      alg: "RS256",
                                      use: "sig",
                                  },
                              ],
                          }
                        : {
                              issuer,
                              authorization_endpoint: `${issuer}/authorize`,
                              token_endpoint: `${issuer}/token`,
                              jwks_uri: `${issuer}/jwks`,
                              id_token_signing_alg_values_supported: ["RS256"],
                          },
                ),
            );
        });
        await new Promise<void>((done) => idp.listen(0, "127.0.0.1", done));
        // SAFETY: a TCP server listening on a port reports an AddressInfo.
        issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });
        auth = createAuth({ APP_URL: "http://localhost:5173", APP_SECRET: "x".repeat(32) }, db);

        // The first sign-up becomes the instance admin.
        const { user } = await auth.api.signUpEmail({
            body: {
                name: "Admin",
                email: "admin@corp.test",
                password: "test-password-long-enough",
            },
        });

        adminOrganization = randomUUID();
        await db.$client.query(
            `INSERT INTO organization (id, name, slug, created_at) VALUES ($1, 'Corp', $2, now())`,
            [adminOrganization, `org-${adminOrganization}`],
        );
        await db.$client.query(
            `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'owner', now())`,
            [randomUUID(), adminOrganization, user.id],
        );
        instanceAdmin = sessionContext(user.id, adminOrganization, "admin");
        otherOrganization = await insertUserWithOrganization(db, "owner", "Owner", "o@other.test");
        owner = sessionContext("owner", otherOrganization, "user");
    }, 30_000);

    afterAll(async () => {
        idp?.close();
        await db?.$client.end();

        if (admin) await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    it("lets only instance admins configure a provider, never through an API key", async () => {
        await expect(
            call(oidcRouter.save, { ...settings, issuer, clientSecret: "s" }, { context: owner }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        const apiKey = {
            ...instanceAdmin,
            apiKey: { id: "k", name: "k", organizationId: adminOrganization },
        };

        await expect(call(oidcRouter.list, undefined, { context: apiKey })).rejects.toMatchObject({
            code: "FORBIDDEN",
        });
    });

    it("requires a secret, keeps it write-only and rejects an unreachable issuer", async () => {
        await expect(
            call(oidcRouter.save, { ...settings, issuer }, { context: instanceAdmin }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
            call(
                oidcRouter.save,
                { ...settings, issuer: "http://127.0.0.1:1", clientSecret: "s" },
                { context: instanceAdmin },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const saved = await call(
            oidcRouter.save,
            {
                ...settings,
                issuer: `${issuer}/`,
                clientSecret: "first-secret",
                domains: ["@Corp.test"],
            },
            { context: instanceAdmin },
        );

        // Saving again without a secret keeps the stored one.
        await call(oidcRouter.save, { ...settings, issuer }, { context: instanceAdmin });

        expect(saved).toEqual({ ...settings, issuer });

        const loaded = await call(oidcRouter.list, undefined, { context: instanceAdmin });

        expect(loaded).toEqual({
            callbackUrlPrefix: expect.stringMatching(/\/api\/auth\/callback\/oidc-$/u),
            providers: [{ ...settings, issuer }],
        });
        expect(JSON.stringify(loaded)).not.toContain("secret");

        const { rows } = await db.$client.query<{ client_secret: string }>(
            "SELECT client_secret FROM oidc_providers",
        );

        expect(rows).toHaveLength(1);
        expect(rows[0]!.client_secret.startsWith("enc:v1:")).toBe(true);
        expect(await db.select({ secret: oidcProviders.clientSecret }).from(oidcProviders)).toEqual(
            [{ secret: "first-secret" }],
        );
    });

    it("keeps several providers per organization, each domain on one of them", async () => {
        const second = { ...settings, id: randomUUID(), name: "Contractors", issuer };

        await call(
            oidcRouter.save,
            { ...second, clientSecret: "s", domains: ["contractors.test"] },
            { context: instanceAdmin },
        );

        const { providers } = await call(oidcRouter.list, undefined, { context: instanceAdmin });

        expect(providers.map((provider) => provider.name)).toEqual(["Contractors", "Corp SSO"]);

        // Same organization or not, a domain leads to exactly one provider.
        await expect(
            call(
                oidcRouter.save,
                { ...second, domains: ["contractors.test", "corp.test"] },
                { context: instanceAdmin },
            ),
        ).rejects.toMatchObject({
            code: "CONFLICT",
            message: "corp.test already signs in through another provider.",
        });

        const otherAdmin = sessionContext("owner", otherOrganization, "admin");

        await expect(
            call(
                oidcRouter.save,
                { ...second, clientSecret: "s", domains: ["contractors.test"] },
                { context: otherAdmin },
            ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
            call(oidcRouter.remove, { id: second.id }, { context: otherAdmin }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        await call(oidcRouter.remove, { id: second.id }, { context: instanceAdmin });
    });

    it("turns password sign-in off for the domain, except for instance admins", async () => {
        await setSignupsEnabled(db, true);
        await expect(
            auth.api.signUpEmail({
                body: {
                    name: "New",
                    email: "new@corp.test",
                    password: "test-password-long-enough",
                },
            }),
        ).rejects.toMatchObject({
            body: { message: expect.stringContaining("Continue with Corp SSO") },
        });

        await expect(
            auth.api.signInEmail({
                body: { email: "admin@corp.test", password: "test-password-long-enough" },
            }),
        ).resolves.toMatchObject({ user: { email: "admin@corp.test" } });

        const lookup = await auth.api.lookupOidcProvider({ body: { email: "Someone@CORP.test" } });
        expect(lookup.provider).toMatchObject({ name: "Corp SSO", allowPasswordLogin: false });
        expect(await auth.api.lookupOidcProvider({ body: { email: "a@else.test" } })).toEqual({
            provider: null,
        });
    });

    const base = "http://localhost:5173";
    const providerId = `oidc-${settings.id}`;

    function startSignIn(id: string) {
        return auth.handler(
            new Request(`${base}/api/auth/sign-in/social`, {
                method: "POST",
                headers: { origin: base, "content-type": "application/json" },
                body: JSON.stringify({
                    provider: id,
                    callbackURL: "/",
                    errorCallbackURL: "/login?next=%2Fprojects",
                }),
            }),
        );
    }

    /** Signs `email` in through the IdP's redirect, finishing the callback on `via`. */
    async function signInWithCode(email: string, id = providerId, via = auth) {
        const start = await startSignIn(id);

        // SAFETY: sign-in/social answers with the IdP's authorization URL.
        const authorize = new URL(((await start.json()) as { url: string }).url);

        const cookie = start.headers
            .getSetCookie()
            .map((header) => header.split(";")[0])
            .join("; ");

        codeLogin.email = email;
        codeLogin.nonce = authorize.searchParams.get("nonce") ?? "";

        const callback = await via.handler(
            new Request(
                `${base}/api/auth/callback/${id}?code=c&state=${authorize.searchParams.get("state")}`,
                { headers: { cookie } },
            ),
        );

        return { authorize, callback };
    }

    async function memberships(email: string) {
        const { rows } = await db.$client.query(
            `SELECT m.organization_id AS organization, m.role
             FROM "user" u JOIN member m ON m.user_id = u.id WHERE u.email = $1`,
            [email],
        );

        return rows;
    }

    it("signs in on the provider's domains, joining its organization once", async () => {
        const first = await signInWithCode("sso@corp.test");

        expect(first.callback.headers.get("location")).toBe("/");

        await signInWithCode("sso@corp.test");
        expect(await memberships("sso@corp.test")).toEqual([
            { organization: adminOrganization, role: "member" },
        ]);

        const { rows: grants } = await db.$client.query(
            `SELECT g.project_id FROM member_grants g JOIN member m ON m.id = g.member_id
             JOIN "user" u ON u.id = m.user_id WHERE u.email = 'sso@corp.test'`,
        );

        expect(grants).toEqual([{ project_id: null }]);

        // The IdP may not vouch for addresses outside the provider's domains.
        const outside = await signInWithCode("victim@other.test");

        expect(outside.callback.headers.get("location")).toMatch(
            /^\/login\?next=%2Fprojects&error=/u,
        );
        expect(await memberships("victim@other.test")).toEqual([]);
    });

    it("refuses bare ID tokens, whose nonce the server never issued", async () => {
        await expect(
            auth.api.signInSocial({
                body: {
                    provider: providerId,
                    callbackURL: "/",
                    idToken: {
                        token: idToken(issuer, "clowder", "sso@corp.test", "n"),
                        nonce: "n",
                    },
                },
            }),
        ).rejects.toMatchObject({
            body: { message: "Sign in through the provider's login page." },
        });
    });

    it("links an existing account only when the provider is set to", async () => {
        // The instance admin signed up with a password as admin@corp.test; even a verified email
        // doesn't link while the switch is off.
        const refused = await signInWithCode("admin@corp.test");

        expect(refused.callback.headers.get("location")).toBe(
            "/login?next=%2Fprojects&error=account_not_linked",
        );

        await call(
            oidcRouter.save,
            { ...settings, issuer, linkAccounts: true },
            { context: instanceAdmin },
        );

        const linked = await signInWithCode("admin@corp.test");

        expect(linked.callback.headers.get("location")).toBe("/");

        const { rows } = await db.$client.query(
            "SELECT user_id FROM account WHERE provider_id = $1 AND account_id = $2",
            [providerId, "sub-admin@corp.test"],
        );

        expect(rows).toEqual([{ user_id: instanceAdmin.session!.user.id }]);
    });

    it("finishes a redirect sign-in on a replica that never saw it start", async () => {
        const replica = createAuth({ APP_URL: base, APP_SECRET: "x".repeat(32) }, db);

        const { authorize, callback } = await signInWithCode("code@corp.test", providerId, replica);

        expect(authorize.origin).toBe(issuer);
        expect(callback.status).toBe(302);
        expect(callback.headers.get("location")).toBe("/");

        const { rows } = await db.$client.query(
            `SELECT m.role, s.active_organization_id AS active
             FROM "user" u JOIN member m ON m.user_id = u.id JOIN session s ON s.user_id = u.id
             WHERE u.email = $1`,
            ["code@corp.test"],
        );

        expect(rows).toEqual([{ role: "member", active: adminOrganization }]);
    });

    it("stops a removed provider mid-sign-in and gives its domains passwords back", async () => {
        const removed = { ...settings, id: randomUUID(), name: "Old", issuer };
        const id = `oidc-${removed.id}`;

        await call(
            oidcRouter.save,
            { ...removed, clientSecret: "s", domains: ["old.test"] },
            { context: instanceAdmin },
        );

        const start = await startSignIn(id);

        // SAFETY: sign-in/social answers with the IdP's authorization URL.
        const { url } = (await start.json()) as { url: string };
        const state = new URL(url).searchParams.get("state");

        const cookie = start.headers
            .getSetCookie()
            .map((header) => header.split(";")[0])
            .join("; ");

        await call(oidcRouter.remove, { id: removed.id }, { context: instanceAdmin });

        // This replica still holds the provider it registered for the sign-in.
        const callback = await auth.handler(
            new Request(`${base}/api/auth/callback/${id}?code=c&state=${state}`, {
                headers: { cookie },
            }),
        );

        expect(callback.status).toBe(302);
        expect(callback.headers.get("location")).toMatch(
            /^\/login\?next=%2Fprojects&error=oauth_provider_not_found/u,
        );
        expect((await startSignIn(id)).status).toBe(404);
        expect(await auth.api.lookupOidcProvider({ body: { email: "a@old.test" } })).toEqual({
            provider: null,
        });
        await expect(
            auth.api.signUpEmail({
                body: { name: "Old", email: "a@old.test", password: "test-password-long-enough" },
            }),
        ).resolves.toMatchObject({ user: { email: "a@old.test" } });
    });

    it("leaves a disabled provider's domains to passwords", async () => {
        await call(
            oidcRouter.save,
            { ...settings, issuer, enabled: false },
            { context: instanceAdmin },
        );

        expect((await startSignIn(providerId)).status).toBe(404);
        expect(await auth.api.lookupOidcProvider({ body: { email: "a@corp.test" } })).toEqual({
            provider: null,
        });
        await expect(
            auth.api.signUpEmail({
                body: {
                    name: "New",
                    email: "new@corp.test",
                    password: "test-password-long-enough",
                },
            }),
        ).resolves.toMatchObject({ user: { email: "new@corp.test" } });
    });
});
