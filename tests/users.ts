import { randomUUID } from "node:crypto";
import type { Database } from "@clowder/db";
import { grantEverything } from "@clowder/db/member-grants";
import { member } from "@clowder/db/schema/index";

/**
 * Inserts a user who owns a new organization, as after /setup. Sign-up alone no longer
 * creates one. Returns the organization id.
 */
export async function insertUserWithOrganization(
    db: Database,
    userId: string,
    name: string,
    email: string,
) {
    const organizationId = randomUUID();

    await db.$client.query(`INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)`, [
        userId,
        name,
        email,
    ]);
    await db.$client.query(
        `INSERT INTO organization (id, name, slug, created_at) VALUES ($1, $2, $3, now())`,
        [organizationId, `${name}'s organization`, `org-${organizationId}`],
    );
    await db.$client.query(
        `INSERT INTO member (id, organization_id, user_id, role, created_at)
         VALUES ($1, $2, $3, 'owner', now())`,
        [randomUUID(), organizationId, userId],
    );

    return organizationId;
}

/**
 * Lets every member inserted so far do everything, like joining through an invitation does. Members
 * without grants can do nothing.
 */
export async function grantMembers(db: Database) {
    const members = await db.select({ id: member.id }).from(member);

    for (const { id } of members) await grantEverything(db, id);
}
