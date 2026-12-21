import { and, eq } from "drizzle-orm";

import {
    memberScopeCatalog,
    type ApiKeyPermissions,
    type MemberPermissions,
} from "./api-key-scopes";
import type { ApiKeyTargets } from "./api-keys";
import type { Database } from "./index";
import { isOwner } from "./roles";
import { member, memberGrants } from "./schema";

/** Permissions in some projects or environments. Null permissions allow everything. */
export type Grant = {
    permissions: ApiKeyPermissions | MemberPermissions | null;
    targets: ApiKeyTargets;
};

/** A member's grants as they are now, or null for someone outside the organization. */
export async function loadMemberGrants(
    db: Pick<Database, "select">,
    userId: string,
    organizationId: string,
): Promise<Grant[] | null> {
    const rows = await db
        .select({
            role: member.role,
            projectId: memberGrants.projectId,
            environmentId: memberGrants.environmentId,
            permissions: memberGrants.permissions,
        })
        .from(member)
        .leftJoin(memberGrants, eq(memberGrants.memberId, member.id))
        .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId)));

    if (rows.length === 0) return null;

    if (rows.some((row) => isOwner(row.role)))
        return [{ permissions: null, targets: { scope: "all" } }];

    return rows.flatMap(({ projectId, environmentId, permissions }) => {
        // The join's empty row, for a member without grants.
        if (!permissions) return [];

        const targets: ApiKeyTargets = projectId
            ? {
                  scope: "selected",
                  projects: new Map([[projectId, environmentId ? new Set([environmentId]) : null]]),
              }
            : { scope: "all" };

        return [{ permissions, targets }];
    });
}

/**
 * Gives a member who just joined every permission in the whole organization.
 * shortcut: everyone joins with full access, until invitations and sign-in providers carry grants.
 */
export async function grantEverything(db: Pick<Database, "insert">, memberId: string) {
    await db
        .insert(memberGrants)
        .values({ memberId, permissions: memberScopeCatalog })
        .onConflictDoNothing();
}
