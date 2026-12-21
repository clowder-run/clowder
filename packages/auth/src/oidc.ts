import type { Database } from "@clowder/db";
import {
    emailDomain,
    findOidcProviderForEmail,
    getEnabledOidcProvider,
    oidcProviderPrefix,
    type OidcProvider,
} from "@clowder/db/oidc";
import { user } from "@clowder/db/schema/auth";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { isAdmin } from "./instance-admin";

type AuthContext = Parameters<NonNullable<BetterAuthPlugin["init"]>>[0];

const providerIdSchema = z
    .string()
    .startsWith(oidcProviderPrefix)
    .transform((id) => id.slice(oidcProviderPrefix.length))
    .pipe(z.uuid());

/** The row id behind a Better Auth provider id like `oidc-<uuid>`, if it is one of ours. */
export function oidcProviderRowId(providerId: string | undefined) {
    const parsed = providerIdSchema.safeParse(providerId);

    return parsed.success ? parsed.data : undefined;
}

export function oidcDiscoveryUrl(issuer: string) {
    return `${issuer.replace(/\/+$/u, "")}/.well-known/openid-configuration`;
}

const profileSchema = z.looseObject({
    email: z.string().optional(),
    name: z.string().optional(),
    preferred_username: z.string().optional(),
    picture: z.string().optional(),
});

/**
 * Registers the provider as a social provider on the shared auth context, replacing any copy
 * built before it was last saved. Runs on every sign-in and callback, so every replica sees the
 * current row and nothing is cached across restarts.
 */
async function registerProvider(context: AuthContext, provider: OidcProvider) {
    const providerId = `${oidcProviderPrefix}${provider.id}`;

    // Built against no other providers, so the copy from an earlier request isn't "shadowed".
    const { context: built } = await genericOAuth({
        config: [
            {
                providerId,
                name: provider.name,
                clientId: provider.clientId,
                clientSecret: provider.clientSecret,
                discoveryUrl: oidcDiscoveryUrl(provider.issuer),
                scopes: ["openid", "email", "profile"],
                pkce: true,
                requireIdTokenVerification: true,
                mapProfileToUser: (raw) => {
                    const profile = profileSchema.parse(raw);

                    return {
                        email: profile.email?.toLowerCase(),
                        // Better Auth attaches a first sign-in to an existing account with this
                        // email only when this is true, so the provider's switch alone decides.
                        emailVerified: provider.linkAccounts,
                        name: profile.name || profile.preferred_username || profile.email,
                        image: profile.picture,
                    };
                },
            },
        ],
    }).init({ ...context, socialProviders: [] });

    const registered = built.socialProviders.find((candidate) => candidate.id === providerId);

    if (!registered)
        throw new APIError("BAD_GATEWAY", {
            message: `${provider.name} is unreachable. Try again or contact your administrator.`,
        });

    // An IdP may only sign in addresses on the domains this provider claims.
    const getUserInfo = registered.getUserInfo.bind(registered);
    registered.getUserInfo = async (tokens) => {
        const info = await getUserInfo(tokens);

        return info && provider.domains.includes(emailDomain(info.user.email ?? "")) ? info : null;
    };

    // Mutated in place: requests see shallow copies of the context sharing this array.
    const index = context.socialProviders.findIndex((candidate) => candidate.id === providerId);

    if (index === -1) context.socialProviders.unshift(registered);
    else context.socialProviders[index] = registered;
}

/** Password sign-in stays open to instance admins so they can always fix a broken setup. */
async function assertPasswordAllowed(database: Database, email: string | undefined) {
    if (!email) return;

    const provider = await findOidcProviderForEmail(database, email);

    if (!provider || provider.allowPasswordLogin) return;

    const [existing] = await database
        .select({ role: user.role })
        .from(user)
        .where(eq(sql`lower(${user.email})`, email.trim().toLowerCase()))
        .limit(1);

    if (isAdmin(existing?.role)) return;

    throw new APIError("FORBIDDEN", {
        message: `Password sign-in is turned off for this domain. Continue with ${provider.name}.`,
    });
}

const oauthPaths = new Set(["/sign-in/social", "/link-social", "/callback/:id"]);

export type OidcLookupResponse = {
    provider: { id: string; name: string; allowPasswordLogin: boolean } | null;
};

export interface OidcPlugin {
    id: string;
    endpoints: {
        lookupOidcProvider: ((input: { body: { email: string } }) => Promise<OidcLookupResponse>) &
            NonNullable<BetterAuthPlugin["endpoints"]>[string];
    };
    hooks: BetterAuthPlugin["hooks"];
    rateLimit: BetterAuthPlugin["rateLimit"];
}

export function oidcPlugin(database: Database): OidcPlugin {
    const hooks: BetterAuthPlugin["hooks"] = {
        before: [
            {
                matcher: (ctx) => oauthPaths.has(ctx.path ?? ""),
                handler: createAuthMiddleware(async (ctx) => {
                    const id = oidcProviderRowId(ctx.body?.provider ?? ctx.params?.id);

                    if (!id) return;

                    // The login form only redirects; a bare ID token has no server-bound nonce.
                    if (ctx.body?.idToken)
                        throw new APIError("BAD_REQUEST", {
                            message: "Sign in through the provider's login page.",
                        });

                    const provider = await getEnabledOidcProvider(database, id);

                    if (provider) return registerProvider(ctx.context, provider);

                    // Drop a copy registered before it was removed or disabled.
                    const stale = ctx.context.socialProviders.findIndex(
                        (candidate) => candidate.id === `${oidcProviderPrefix}${id}`,
                    );

                    if (stale !== -1) ctx.context.socialProviders.splice(stale, 1);

                    // Better Auth's callback then sends the browser back to the saved error URL.
                    if (ctx.path === "/callback/:id") return;

                    throw new APIError("NOT_FOUND", {
                        message: "This sign-in provider no longer exists.",
                    });
                }),
            },
            {
                matcher: (ctx) => ctx.path === "/sign-in/email" || ctx.path === "/sign-up/email",
                handler: createAuthMiddleware(async (ctx) => {
                    await assertPasswordAllowed(database, ctx.body?.email);
                }),
            },
        ],
    };

    return {
        id: "clowder-oidc",
        endpoints: {
            lookupOidcProvider: createAuthEndpoint(
                "/oidc/lookup",
                { method: "POST", body: z.object({ email: z.email() }) },
                async (ctx) => {
                    const provider = await findOidcProviderForEmail(database, ctx.body.email);

                    return ctx.json({
                        provider: provider
                            ? {
                                  id: `${oidcProviderPrefix}${provider.id}`,
                                  name: provider.name,
                                  allowPasswordLogin: provider.allowPasswordLogin,
                              }
                            : null,
                    });
                },
            ),
        },
        hooks,
        rateLimit: [{ pathMatcher: (path) => path === "/oidc/lookup", window: 60, max: 20 }],
    };
}
