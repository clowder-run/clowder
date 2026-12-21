import { ORPCError } from "@orpc/server";
import { isAdmin } from "@clowder/auth/instance-admin";
import { oidcDiscoveryUrl } from "@clowder/auth/oidc";
import { appUrl } from "@clowder/config/env";
import { oidcProviderPrefix } from "@clowder/db/oidc";
import { oidcProviders } from "@clowder/db/schema/index";
import { and, arrayOverlaps, asc, eq, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../audit";
import { organizationProcedure } from "..";
import { unscoped } from "../scopes";

const text = (max: number) => v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

const domain = v.pipe(
    v.string(),
    v.trim(),
    v.toLowerCase(),
    v.transform((value) => value.replace(/^@/u, "")),
    v.regex(
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u,
        "Enter an email domain, like example.com.",
    ),
);

const input = v.object({
    // Picked by the browser, so the redirect URI is known before the provider is saved.
    id: v.pipe(v.string(), v.uuid()),
    name: text(80),
    issuer: v.pipe(
        text(2048),
        v.url("Enter the issuer URL."),
        v.regex(/^https?:\/\//iu, "Use an http or https URL."),
        v.transform((url) => url.replace(/\/+$/u, "")),
    ),
    clientId: text(512),
    // Left out to keep the stored secret.
    clientSecret: v.optional(text(2048)),
    domains: v.pipe(v.array(domain), v.minLength(1, "Add at least one domain."), v.maxLength(50)),
    enabled: v.boolean(),
    allowPasswordLogin: v.boolean(),
    linkAccounts: v.boolean(),
});

const providerColumns = {
    id: oidcProviders.id,
    name: oidcProviders.name,
    issuer: oidcProviders.issuer,
    clientId: oidcProviders.clientId,
    domains: oidcProviders.domains,
    enabled: oidcProviders.enabled,
    allowPasswordLogin: oidcProviders.allowPasswordLogin,
    linkAccounts: oidcProviders.linkAccounts,
};

/**
 * Whoever controls a provider can sign in as any user on its domains, so only instance admins
 * configure them, and never through an API key.
 */
const instanceAdminProcedure = organizationProcedure.meta(unscoped()).use(({ context, next }) => {
    if (context.apiKey || !isAdmin(context.session?.user.role))
        throw new ORPCError("FORBIDDEN", {
            message: "Only instance admins manage single sign-on.",
        });

    return next();
});

function notFound() {
    return new ORPCError("NOT_FOUND", { message: "Sign-in provider not found." });
}

// Saving a typo would only surface at sign-in, after password logins may already be off.
async function assertDiscoverable(issuer: string, signal: AbortSignal | undefined) {
    // Sign-in skips a provider without these, or keys its accounts by a missing `id` claim.
    const discovery = v.object({
        issuer: v.string(),
        authorization_endpoint: v.string(),
        token_endpoint: v.string(),
        jwks_uri: v.string(),
        id_token_signing_alg_values_supported: v.pipe(v.array(v.string()), v.minLength(1)),
    });

    try {
        const response = await fetch(oidcDiscoveryUrl(issuer), {
            signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
        });

        if (response.ok && v.is(discovery, await response.json())) return;
    } catch {}

    throw new ORPCError("BAD_REQUEST", {
        message: `No OpenID configuration at ${oidcDiscoveryUrl(issuer)}. Check the issuer URL.`,
    });
}

export const oidcRouter = {
    list: instanceAdminProcedure.handler(async ({ context: { db, organizationId } }) => ({
        // Plus the provider id; Better Auth's callback route for it.
        callbackUrlPrefix: `${(appUrl() ?? "").replace(/\/+$/u, "")}/api/auth/callback/${oidcProviderPrefix}`,
        providers: await db
            .select(providerColumns)
            .from(oidcProviders)
            .where(eq(oidcProviders.organizationId, organizationId))
            .orderBy(asc(oidcProviders.name)),
    })),
    // Creates the provider, or updates it when the id exists. Never returns the client secret.
    save: instanceAdminProcedure
        .meta(
            audit("oidc_provider.save", "oidc_provider", [
                "enabled",
                "allowPasswordLogin",
                "linkAccounts",
            ]),
        )
        .input(input)
        .handler(async ({ context: { db, organizationId }, input, signal }) => {
            const domains = [...new Set(input.domains)].sort();

            await assertDiscoverable(input.issuer, signal);

            return db.transaction(async (tx) => {
                // Serializes saves, so two can't both claim a domain between check and write.
                await tx.execute(
                    sql`SELECT pg_advisory_xact_lock(hashtextextended('clowder/oidc-domains', 0))`,
                );

                // A domain must lead to exactly one provider at sign-in.
                const [taken] = await tx
                    .select({ domains: oidcProviders.domains })
                    .from(oidcProviders)
                    .where(
                        and(
                            ne(oidcProviders.id, input.id),
                            arrayOverlaps(oidcProviders.domains, domains),
                        ),
                    )
                    .limit(1);

                if (taken)
                    throw new ORPCError("CONFLICT", {
                        message: `${domains.filter((item) => taken.domains.includes(item)).join(", ")} already signs in through another provider.`,
                    });

                const [existing] = await tx
                    .select({ organizationId: oidcProviders.organizationId })
                    .from(oidcProviders)
                    .where(eq(oidcProviders.id, input.id))
                    .limit(1);

                if (existing && existing.organizationId !== organizationId) throw notFound();

                if (!existing && !input.clientSecret)
                    throw new ORPCError("BAD_REQUEST", { message: "Enter the client secret." });

                const values = {
                    name: input.name,
                    issuer: input.issuer,
                    clientId: input.clientId,
                    domains,
                    enabled: input.enabled,
                    allowPasswordLogin: input.allowPasswordLogin,
                    linkAccounts: input.linkAccounts,
                    ...(input.clientSecret && { clientSecret: input.clientSecret }),
                };

                const [saved] = existing
                    ? await tx
                          .update(oidcProviders)
                          .set(values)
                          .where(eq(oidcProviders.id, input.id))
                          .returning(providerColumns)
                    : await tx
                          .insert(oidcProviders)
                          .values({
                              ...values,
                              id: input.id,
                              organizationId,
                              clientSecret: input.clientSecret!,
                          })
                          .returning(providerColumns);

                return saved!;
            });
        }),
    remove: instanceAdminProcedure
        .meta(audit("oidc_provider.delete", "oidc_provider"))
        .input(v.object({ id: v.pipe(v.string(), v.uuid()) }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [removed] = await db
                .delete(oidcProviders)
                .where(
                    and(
                        eq(oidcProviders.id, input.id),
                        eq(oidcProviders.organizationId, organizationId),
                    ),
                )
                .returning({ id: oidcProviders.id });

            if (!removed) throw notFound();
        }),
};
