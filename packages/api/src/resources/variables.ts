import { resources } from "@clowder/db/schema/index";
import { encryptVariables, type ResourceSettings } from "@clowder/db/secret-column";
import { referencedResourceIds, referenceEnv } from "@clowder/workflows/references";
import { sql } from "drizzle-orm";

/** An unreadable `.env` or manifest references nothing; the Variables page or a deploy reports it. */
export function referencedIds(
    resource: Pick<typeof resources.$inferSelect, "type" | "settings" | "spec" | "draftSpec">,
) {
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
