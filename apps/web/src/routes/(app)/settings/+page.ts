import { tabOfSection } from "$lib/components/settings/settings-tabs";
import { redirect } from "@sveltejs/kit";

export function load({ url }) {
    const section = url.searchParams.get("section");

    if (!section) return;

    // Notifications moved out of the settings; old links still open them.
    if (section === "notifications") redirect(308, "/notifications");

    const params = new URLSearchParams(url.searchParams);
    params.delete("section");
    params.set("tab", tabOfSection(section));
    redirect(308, `/settings?${params}`);
}
