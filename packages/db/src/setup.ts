import { and, eq, gt, lt, or, sql } from "drizzle-orm";
import type { Database } from ".";
import { invitation, user } from "./schema/auth";

/** A fresh install has no accounts yet; its first sign-up becomes the instance admin. */
export async function isSetupRequired(db: Database) {
    const [anyUser] = await db.select({ id: user.id }).from(user).limit(1);

    return anyUser === undefined;
}

/** Lets invited people create an account while public sign-ups are closed. */
export async function hasPendingInvitation(db: Database, invitationId: string, email: string) {
    const [pending] = await db
        .select({ id: invitation.id })
        .from(invitation)
        .where(
            and(
                eq(invitation.id, invitationId),
                eq(sql`lower(${invitation.email})`, email.trim().toLowerCase()),
                eq(invitation.status, "pending"),
                gt(invitation.expiresAt, new Date()),
            ),
        )
        .limit(1);

    return pending !== undefined;
}

export async function isInvitationPending(db: Database, invitationId: string) {
    const [pending] = await db
        .select({ id: invitation.id })
        .from(invitation)
        .where(
            and(
                eq(invitation.id, invitationId),
                eq(invitation.status, "pending"),
                gt(invitation.expiresAt, new Date()),
            ),
        )
        .limit(1);

    return pending !== undefined;
}

/**
 * Makes `userId` the instance admin when it is the first account of a fresh install. Runs after
 * the account is committed, under a lock, so two sign-ups at once can't both become admin.
 */
export async function claimFirstAdmin(db: Database, userId: string) {
    await db.transaction(async (tx) => {
        await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended('clowder/first-admin', 0))`,
        );

        const [account] = await tx
            .select({ createdAt: user.createdAt })
            .from(user)
            .where(eq(user.id, userId));

        if (!account) return;

        const [other] = await tx
            .select({ id: user.id })
            .from(user)
            .where(
                or(
                    eq(user.role, "admin"),
                    lt(user.createdAt, account.createdAt),
                    and(eq(user.createdAt, account.createdAt), lt(user.id, userId)),
                ),
            )
            .limit(1);

        if (!other) await tx.update(user).set({ role: "admin" }).where(eq(user.id, userId));
    });
}
