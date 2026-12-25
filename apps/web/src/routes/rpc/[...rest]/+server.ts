import { getRequestEvent } from "$app/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { onError } from "@orpc/server";
import { appRouter } from "@clowder/api/routers/index";
import type { RequestHandler } from "@sveltejs/kit";

import { extractApiKey } from "$lib/server/api-key";
import { logRpcError } from "$lib/server/rpc-errors";
import { createContext } from "../../../context";

// The browser talks RPC over the /rpc WebSocket ($lib/server/rpc-socket.ts). This route only
// serves the REST API, since API key clients send headers a WebSocket cannot carry.
const apiHandler = new OpenAPIHandler(appRouter, {
    interceptors: [
        onError((error) =>
            logRpcError(
                getRequestEvent().locals.log,
                error instanceof Error ? error : new Error(String(error)),
            ),
        ),
    ],
});

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const handle: RequestHandler = async (event) => {
    // Browsers attach session cookies to cross-site requests, and SvelteKit's own CSRF check only
    // covers form content types. API keys are not ambient, so only cookie callers are checked.
    if (!extractApiKey(event.request.headers)) {
        const origin = event.request.headers.get("origin");
        const fetchSite = event.request.headers.get("sec-fetch-site");

        if ((origin && origin !== event.url.origin) || (fetchSite && fetchSite !== "same-origin"))
            return new Response("Cross-origin requests need an API key.", { status: 403 });

        if (MUTATING_METHODS.has(event.request.method)) {
            const contentType = event.request.headers.get("content-type")?.toLowerCase() ?? "";

            if (!contentType.startsWith("application/json"))
                return new Response("JSON content type is required.", { status: 415 });
        }
    }

    const context = await createContext(event);

    const { response } = await apiHandler.handle(event.request, {
        prefix: "/rpc/api",
        context,
    });

    return response ?? new Response("Not found", { status: 404 });
};

export const HEAD = handle;

export const GET = handle;

export const POST = handle;

export const PUT = handle;

export const PATCH = handle;

export const DELETE = handle;
