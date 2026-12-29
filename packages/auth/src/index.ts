import type { Database } from "@clowder/db";
import * as schema from "@clowder/db/schema/auth";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
// Without Kysely, which only its own database adapters use.
import { betterAuth } from "better-auth/minimal";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { getSignupsEnabled } from "@clowder/db/settings";
import { claimFirstAdmin, hasPendingInvitation, isSetupRequired } from "@clowder/db/setup";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { z } from "zod";
import { admin } from "better-auth/plugins/admin";
import { organization } from "better-auth/plugins/organization";
import { memberAc, ownerAc } from "better-auth/plugins/organization/access";
import { joinOidcOrganization } from "@clowder/db/oidc";
import {
    getOrganizationMembership,
    listUserOrganizations,
    organizationHasInfrastructure,
} from "@clowder/db/organizations";
import { isOwner } from "@clowder/db/roles";

import { auditPlugin } from "./audit";
import { CLIENT_IP_HEADER } from "./client-ip";
import { instanceAdminPlugin } from "./instance-admin";
import { oidcProviderRowId, oidcPlugin } from "./oidc";
import { createSessionStorage } from "./session-storage";
// Lets tsc name the zod types in createAuth's inferred return type (TS2883).
import type {} from "zod/v4/core";

export type AuthConfig = {
    APP_URL: string;
    APP_SECRET: string;
    /** Dragonfly/Redis for sessions and rate limits. Unset keeps everything in Postgres. */
    REDIS_URL?: string;
};

export { CLIENT_IP_HEADER };

// Exported so tsc emits a named reference instead of inlining better-auth's plugin types (TS7056).
export interface AdminPlugin extends ReturnType<typeof admin<{}>> {}

export interface OrganizationPlugin extends ReturnType<typeof organization> {}

/**
 * `cookiePlugin` lets the host framework write cookies set by server-side auth calls
 * (SvelteKit's `sveltekitCookies`). Better Auth requires it to be the last plugin.
 */
export function createAuth(env: AuthConfig, database: Database, cookiePlugin?: BetterAuthPlugin) {
    const redisUrl = env.REDIS_URL?.trim();
    // Better Auth appends "/api/auth" verbatim, so a trailing slash would route auth to "//api/auth".
    const appUrl = env.APP_URL.replace(/\/+$/u, "");

    const hooks: BetterAuthOptions["hooks"] = {
        before: createAuthMiddleware(async (ctx) => {
            if (ctx.path === "/sign-up/email" && !(await canSignUp(database, ctx.body))) {
                throw new APIError("FORBIDDEN", { message: "User signups are disabled." });
            }
        }),
        after: createAuthMiddleware(async (ctx) => {
            // Better Auth shows these to every member, but an invitation's id admits its holder.
            if (
                ctx.path === "/organization/list-invitations" ||
                ctx.path === "/organization/get-full-organization"
            ) {
                const session = await getSessionFromCtx(ctx);
                const listed = invitationList.safeParse(ctx.context.returned);
                const full = fullOrganization.safeParse(ctx.context.returned);
                const organizationId = listed.data?.[0]?.organizationId ?? full.data?.id;

                if (!session || !organizationId) return;

                const membership = await getOrganizationMembership(
                    database,
                    session.user.id,
                    organizationId,
                );

                if (membership && isOwner(membership.role)) return;

                return ctx.json(full.success ? { ...full.data, invitations: [] } : []);
            }

            // Creating an organization makes it active; reissue the session cookie so the
            // browser carries the switched session right away.
            if (ctx.path !== "/organization/create") return;

            const session = await getSessionFromCtx(ctx, { disableCookieCache: true });

            if (session) await setSessionCookie(ctx, session);
        }),
    };

    return betterAuth({
        database: drizzleAdapter(database, {
            provider: "pg",
            schema,
        }),
        secondaryStorage: redisUrl ? createSessionStorage(redisUrl) : undefined,
        databaseHooks: {
            user: {
                create: {
                    // The first account of a fresh install becomes the instance admin. Decided
                    // after the insert commits, so concurrent first sign-ups can't both claim it.
                    after: async (user) => {
                        await claimFirstAdmin(database, user.id);
                    },
                },
            },
            session: {
                create: {
                    before: async (session, ctx) => {
                        // Set on OIDC callbacks, whose provider is named so.
                        const oidcProvider = oidcProviderRowId(ctx?.params?.id);

                        const oidcOrganization = oidcProvider
                            ? await joinOidcOrganization(
                                  database,
                                  oidcProvider,
                                  session.userId,
                                  session.ipAddress,
                              )
                            : undefined;

                        const [organization] = await listUserOrganizations(
                            database,
                            session.userId,
                        );

                        return {
                            data: {
                                ...session,
                                activeOrganizationId: oidcOrganization ?? organization?.id ?? null,
                            },
                        };
                    },
                },
            },
        },
        trustedOrigins: [appUrl],
        hooks,
        emailAndPassword: { enabled: true },
        // Clowder never verifies emails, so Better Auth's default would stop an SSO sign-in from
        // ever reaching an existing account. Each provider's `linkAccounts` decides instead.
        account: { accountLinking: { requireLocalEmailVerified: false } },
        session: {
            // No signed session snapshot in a cookie: every request reads the live session, so
            // sign-outs, revoked sessions (e.g. after a password change), and role changes apply
            // at once. With REDIS_URL set that read is a cache hit, otherwise one indexed query.
            cookieCache: { enabled: false },
            // With secondary storage, Postgres keeps a durable copy so a Dragonfly flush or
            // outage falls back to it instead of signing everyone out.
            storeSessionInDatabase: true,
            // listSessions refuses sessions older than freshAge (one day by default). The only
            // other fresh-gated endpoint, unlink-account, can only drop an SSO link, and Better
            // Auth never unlinks someone's last way to sign in.
            freshAge: 0,
        },
        // Invitation and verification tokens must survive a Dragonfly flush.
        verification: { storeInDatabase: true },
        secret: env.APP_SECRET,
        baseURL: appUrl,
        // The default, x-forwarded-for, is client-controlled without a proxy, and without any
        // header every client shares one rate-limit bucket.
        advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
        plugins: [
            // SAFETY: OrganizationPlugin extends organization's return type without adding members.
            organization({
                // Only owners manage members, so an admin gets no more than a member here.
                roles: { owner: ownerAc, admin: memberAc, member: memberAc },
                // Also caps the member list. SSO adds people without checking it, so Better Auth's
                // default of 100 would hide some of them.
                membershipLimit: 10_000,
                organizationHooks: {
                    beforeDeleteOrganization: async ({ organization }) => {
                        if (await organizationHasInfrastructure(database, organization.id))
                            throw new APIError("BAD_REQUEST", {
                                message:
                                    "Delete this organization's clusters and S3 connections first.",
                            });
                    },
                },
            }) as OrganizationPlugin,
            // SAFETY: AdminPlugin extends admin's return type without adding members.
            admin() as AdminPlugin,
            oidcPlugin(database),
            auditPlugin(database),
            instanceAdminPlugin(database),
            ...(cookiePlugin ? [cookiePlugin] : []),
        ],
    });
}

const invitationList = z.array(z.looseObject({ organizationId: z.string() }));

const fullOrganization = z.looseObject({ id: z.string(), invitations: z.array(z.looseObject({})) });

// Untrusted: the id is limited to id characters so that nothing Postgres rejects reaches it.
const invitedSignUp = z.object({ email: z.email(), invitationId: z.string().regex(/^[\w-]+$/u) });

/**
 * Closed sign-ups still admit the first account of a fresh install (the user hook makes it the
 * instance admin) and anyone holding the link to a pending invitation for their email.
 */
async function canSignUp(database: Database, body: z.input<typeof invitedSignUp> | undefined) {
    if (await getSignupsEnabled(database)) return true;

    if (await isSetupRequired(database)) return true;

    const invited = invitedSignUp.safeParse(body);

    return (
        invited.success &&
        (await hasPendingInvitation(database, invited.data.invitationId, invited.data.email))
    );
}
