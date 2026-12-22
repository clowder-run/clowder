// SvelteKit's `$app/navigation` for the dashboard components the hero renders. The hero is a
// picture of the app, so nothing it shows navigates the landing page.

export async function goto(_url: string | URL) {}

/** The hero never navigates, so there is nothing to run after. */
export function afterNavigate() {}
