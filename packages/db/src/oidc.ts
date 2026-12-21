import { and, arrayContains, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Database } from ".";
import { startAudit } from "./audit";
import { grantEverything } from "./member-grants";
import { member, oidcProviders, user } from "./schema";

export type OidcProvider = typeof oidcProviders.$inferSelect;

/** Better Auth's id for a provider is this plus its row id; its callback is `/api/auth/callback/<that>`. */
export const oidcProviderPrefix = "oidc-";

export function emailDomain(email: string) {
    return email.trim().toLowerCase().split("@").at(1) ?? "";
}

export async function getEnabledOidcProvider(db: Database, id: string) {
    const [provider] = await db
        .select()
        .from(oidcProviders)
        .where(and(eq(oidcProviders.id, id), eq(oidcProviders.enabled, true)))
        .limit(1);

    return provider;
}

export async function findOidcProviderForEmail(db: Database, email: string) {
    const domain = emailDomain(email);

    if (!domain) return undefined;

    const [provider] = await db
        .select()
        .from(oidcProviders)
        .where(and(arrayContains(oidcProviders.domains, [domain]), eq(oidcProviders.enabled, true)))
        .limit(1);

    return provider;
}

/** Lets the login form skip its email-first step while nobody uses single sign-on. */
export async function hasEnabledOidcProvider(db: Database) {
    const [provider] = await db
        .select({ id: oidcProviders.id })
        .from(oidcProviders)
        .where(eq(oidcProviders.enabled, true))
        .limit(1);

    return provider !== undefined;
}

/**
 * Signing in through an organization's provider makes the user a member of it, so the IdP decides
 * who gets in. Returns the organization to make active.
 */
export async function joinOidcOrganization(
    db: Database,
    providerId: string,
    userId: string,
    ipAddress?: string | null,
) {
    const provider = await getEnabledOidcProvider(db, providerId);

    if (!provider) return undefined;

    await db.transaction(async (tx) => {
        // `member` has no unique (organization, user), so two first sign-ins at once would both insert.
        await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`clowder/oidc-join/${provider.organizationId}/${userId}`}, 0))`,
        );

        const [existing] = await tx
            .select({ id: member.id })
            .from(member)
            .where(
                and(eq(member.userId, userId), eq(member.organizationId, provider.organizationId)),
            )
            .limit(1);

        if (existing) return;

        const id = randomUUID();

        await tx.insert(member).values({
            id,
            organizationId: provider.organizationId,
            userId,
            role: "member",
            createdAt: new Date(),
        });

        await grantEverything(tx, id);

        const [joined] = await tx.select().from(user).where(eq(user.id, userId));

        await startAudit(
            tx,
            {
                organizationId: provider.organizationId,
                actorType: "user",
                actorId: userId,
                actorName: joined?.name,
                actorEmail: joined?.email,
                ipAddress,
                action: "member.join",
                targetType: "member",
            },
            [{ id, name: joined?.email }],
            "success",
        );
    });

    return provider.organizationId;
}
