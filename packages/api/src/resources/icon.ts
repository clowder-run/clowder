import { resources } from "@clowder/db/schema/index";
import { sql } from "drizzle-orm";

/**
 * Uploaded icons are data URLs of up to a megabyte each. Browsers load them from a cacheable URL
 * instead, served by apps/web/src/routes/resource-icons; the version changes with the icon.
 */
export const resourceIconColumns = {
    icon: sql<
        string | null
    >`case when ${resources.icon} like 'data:%' then null else ${resources.icon} end`,
    iconVersion: sql<
        string | null
    >`case when ${resources.icon} like 'data:%' then left(md5(${resources.icon}), 12) end`,
};

export function resourceIcon(row: { id: string; icon: string | null; iconVersion: string | null }) {
    return row.icon ?? (row.iconVersion ? `/resource-icons/${row.id}?v=${row.iconVersion}` : null);
}
