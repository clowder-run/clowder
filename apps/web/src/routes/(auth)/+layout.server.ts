import { redirect } from "@sveltejs/kit";
import { hasEnabledOidcProvider } from "@clowder/db/oidc";
import { getSignupsEnabled } from "@clowder/db/settings";
import { isInvitationPending, isSetupRequired } from "@clowder/db/setup";
import { invitationIdFrom } from "$lib/params/safe-next";
import { getDb } from "../../services";

export const load = async ({ locals, url }) => {
    if (locals.session) redirect(303, "/");
    const db = getDb();

    // A fresh install has nobody to log in as yet.
    if (await isSetupRequired(db)) redirect(303, "/setup");

    return {
        signupsEnabled: await canShowSignup(url),
        ssoEnabled: await hasEnabledOidcProvider(db),
    };
};

/** Invitees may sign up while public sign-ups are closed; the auth server checks the id and email. */
async function canShowSignup(url: URL) {
    if (await getSignupsEnabled(getDb())) return true;
    const invitationId = invitationIdFrom(url.searchParams.get("next"));

    return invitationId !== undefined && (await isInvitationPending(getDb(), invitationId));
}
