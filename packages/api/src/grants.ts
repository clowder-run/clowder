import type { Database } from "@clowder/db";
import { loadActiveApiKey } from "@clowder/db/api-keys";
import { loadMemberGrants, type Grant } from "@clowder/db/member-grants";
import { session as authSession, user } from "@clowder/db/schema/index";
import { and, eq, gt, lte, or, sql } from "drizzle-orm";

import type { ApiKeyContext, Context } from "./context";

export function apiKeyGrants({ permissions, targets }: ApiKeyContext): Grant[] {
    return [{ permissions: permissions ?? null, targets: targets ?? { scope: "all" } }];
}

/** Whether a signed-in user's session is still active and their account is not banned. */
export async function isLiveSession(
    db: Pick<Database, "select">,
    session: Context["session"],
): Promise<boolean> {
    if (!session?.session.id) return true;

    const now = new Date();

    const [active] = await db
        .select({ id: authSession.id })
        .from(authSession)
        .innerJoin(user, eq(user.id, authSession.userId))
        .where(
            and(
                eq(authSession.id, session.session.id),
                eq(authSession.userId, session.user.id),
                session.session.token ? eq(authSession.token, session.session.token) : undefined,
                gt(authSession.expiresAt, now),
                or(sql`${user.banned} is not true`, lte(user.banExpires, now)),
            ),
        )
        .limit(1);

    return active !== undefined;
}

/**
 * The caller's grants as they are now, or null once their key, session, or membership is gone.
 * For streams, which outlive the check made when they opened.
 */
export async function liveGrants(
    { apiKey, db, session }: Pick<Context, "apiKey" | "db" | "session">,
    organizationId: string,
): Promise<Grant[] | null> {
    if (apiKey) {
        const live = await loadActiveApiKey(db, apiKey.id);

        return live?.organizationId === organizationId ? apiKeyGrants(live) : null;
    }

    if (!session?.user || !(await isLiveSession(db, session))) return null;

    return loadMemberGrants(db, session.user.id, organizationId);
}
