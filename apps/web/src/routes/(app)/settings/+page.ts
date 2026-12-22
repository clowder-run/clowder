import { redirect } from "@sveltejs/kit";

// Notifications moved out of the settings; old links still open them.
export function load({ url }) {
    if (url.searchParams.get("section") === "notifications") redirect(308, "/notifications");
}
