import { ORPCError } from "@orpc/server";
import { resources } from "@clowder/db/schema/index";
import { encryptVariables, type ResourceSettings } from "@clowder/db/secret-column";
import { hasUnreadableEnv } from "@clowder/uncloud/compose";
import { referencedResourceIds, referenceEnv } from "@clowder/workflows/references";
import { sql } from "drizzle-orm";

type Resource = typeof resources.$inferSelect;

/**
 * Refuses what depends on knowing every reference while `resource`'s can't be read: skipping it
 * could delete or move something it uses. Replacing its Variables or deleting it unblocks this.
 */
export function assertReferencesKnown(resource: Pick<Resource, "name" | "settings">) {
    if (hasUnreadableEnv(resource))
        throw new ORPCError("CONFLICT", {
            message: `"${resource.name}"'s Variables can't be decrypted, so Clowder can't tell what it references. Replace them or delete "${resource.name}" first.`,
        });
}

/** The resources `resource` references. Manifests that don't parse reference none; a deploy reports them. */
export function referencedIds(
    resource: Pick<Resource, "name" | "type" | "settings" | "spec" | "draftSpec">,
) {
    assertReferencesKnown(resource);

    try {
        return referencedResourceIds(referenceEnv(resource, resource.draftSpec ?? resource.spec));
    } catch {
        return [];
    }
}

/**
 * SQL for `row`'s settings with `env` as its Variables; `row` must be locked. Unchanged Variables
 * keep their stored text, as encrypting them again would count as an edit in `env_revision`.
 */
export function settingsWithEnv(row: { settings: ResourceSettings }, env: string) {
    return row.settings && "env" in row.settings && row.settings.env === env
        ? sql`${resources.settings}`
        : sql`coalesce(${resources.settings}, '{}'::jsonb) || jsonb_build_object('env', ${encryptVariables(env)}::text)`;
}
