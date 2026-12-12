import { getRequestEvent } from "$app/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { onError } from "@orpc/server";
import { publicRouter } from "@clowder/api/public-api";
import type { RequestHandler } from "@sveltejs/kit";

import { logRpcError } from "$lib/server/rpc-errors";
import { createContext } from "../../../../context";

const apiHandler = new OpenAPIHandler(publicRouter, {
    interceptors: [
        onError((error) =>
            logRpcError(
                getRequestEvent().locals.log,
                error instanceof Error ? error : new Error(String(error)),
            ),
        ),
    ],
});

// Every route refuses requests without a valid API key; see public-api.ts.
const handle: RequestHandler = async (event) => {
    const { response } = await apiHandler.handle(event.request, {
        prefix: "/api/v1",
        context: await createContext(event),
    });

    return response ?? Response.json({ code: "NOT_FOUND", message: "Not found." }, { status: 404 });
};

export const GET = handle;

export const POST = handle;

export const PUT = handle;

export const PATCH = handle;

export const DELETE = handle;
