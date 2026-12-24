import { isOwner } from "@clowder/db/roles";
import { parseAsStringLiteral } from "nuqs-svelte";

export const tabParser = parseAsStringLiteral(["organization", "account", "audit-log"]);

/** The first one opens when the URL names none, or one this person doesn't get. */
export function settingsTabs(organization: { role: string } | undefined) {
    return [
        ...(organization ? [{ id: "organization", label: "Organization" } as const] : []),
        { id: "account", label: "Account" } as const,
        ...(organization && isOwner(organization.role)
            ? [{ id: "audit-log", label: "Audit log" } as const]
            : []),
    ];
}

/** The settings were ten pages under `?section=`; their links open the tab that has it now. */
export function tabOfSection(section: string) {
    if (section === "audit-log") return "audit-log";

    return ["profile", "preferences", "security"].includes(section) ? "account" : "organization";
}
