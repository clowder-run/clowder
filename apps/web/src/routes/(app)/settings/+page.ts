import { browser } from "$app/environment";
import { tabOfSection } from "$lib/components/settings/settings-tabs";
import { redirect } from "@sveltejs/kit";

const tabs = new Map<string | null, () => Promise<object>>([
    [null, () => import("$lib/components/settings/organization-tab.svelte")],
    ["account", () => import("$lib/components/settings/account-tab.svelte")],
    ["audit-log", () => import("$lib/components/settings/organization-audit-log.svelte")],
]);

export function load({ url }) {
    const section = url.searchParams.get("section");

    if (!section) {
        // Starts fetching the tab the page is about to load, which shows it when that fails.
        if (browser)
            void tabs
                .get(url.searchParams.get("tab"))?.()
                .catch(() => {});

        return;
    }

    // Notifications moved out of the settings; old links still open them.
    if (section === "notifications") redirect(308, "/notifications");

    const params = new URLSearchParams(url.searchParams);
    params.delete("section");
    params.set("tab", tabOfSection(section));
    redirect(308, `/settings?${params}`);
}
