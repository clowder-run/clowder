import type { Context as ApiContext } from "@clowder/api/context";
import { verifyApiKey } from "@clowder/db/api-keys";
import type { RequestEvent } from "@sveltejs/kit";

import { extractApiKey } from "$lib/server/api-key";
import { getDb } from "./services";

export async function createContext(event: RequestEvent): Promise<ApiContext> {
    const db = getDb();
    const ipAddress = event.getClientAddress();
    const key = extractApiKey(event.request.headers);

    if (key) {
        const verified = await verifyApiKey(db, key);

        return {
            db,
            ipAddress,
            session: null,
            apiKey: verified.status === "valid" ? verified.apiKey : null,
            apiKeyExpired: verified.status === "expired",
        };
    }

    return {
        db,
        ipAddress,
        session: event.locals.session,
    };
}

export type Context = Awaited<ReturnType<typeof createContext>>;
