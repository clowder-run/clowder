import { loadActiveApiKey } from "@clowder/db/api-keys";
import { loadMemberGrants, type Grant } from "@clowder/db/member-grants";

import type { ApiKeyContext, Context } from "./context";

export function apiKeyGrants({ permissions, targets }: ApiKeyContext): Grant[] {
    return [{ permissions: permissions ?? null, targets: targets ?? { scope: "all" } }];
}

/**
 * The caller's grants as they are now, or null once their key or membership is gone. For streams,
 * which outlive the check made when they opened.
 */
export async function liveGrants(
    { apiKey, db, session }: Pick<Context, "apiKey" | "db" | "session">,
    organizationId: string,
): Promise<Grant[] | null> {
    if (apiKey) {
        const live = await loadActiveApiKey(db, apiKey.id);

        return live?.organizationId === organizationId ? apiKeyGrants(live) : null;
    }

    return session?.user ? loadMemberGrants(db, session.user.id, organizationId) : null;
}
