import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { McpRegistrar } from "@orpc/mcp";
import { onError } from "@orpc/server";

import type { Context } from "./context";
import { apiKeyGrants } from "./grants";
import { publicRouter } from "./public-api";
import { getScopeMeta, hasScope } from "./scopes";

/**
 * The /api/v1 routes as MCP tools (`projects_list`, `resources_deploy`, ...), served over stateless
 * Streamable HTTP. Build it once; each request gets a fresh server bound to the API key that sent
 * it, advertising only the tools its key has scopes for. Requests without a valid key get a 401.
 */
export function createMcpServer(version: string, logError: (error: Error) => void) {
    const interceptors = [
        onError((error) => logError(error instanceof Error ? error : new Error(String(error)))),
    ];

    return async (request: Request, context: Context): Promise<Response> => {
        if (context.apiKeyExpired)
            return Response.json(
                { code: "UNAUTHORIZED", message: "This API key has expired." },
                { status: 401 },
            );

        // API keys only, like /api/v1: a session cookie is ambient, so accepting one would invite CSRF.
        if (!context.apiKey)
            return Response.json(
                {
                    code: "UNAUTHORIZED",
                    message: "Send a valid API key in the x-api-key header or as a Bearer token.",
                },
                { status: 401 },
            );

        const grants = apiKeyGrants(context.apiKey);

        // Bucket credentials stay out of a model's context; other tools are filtered to the key's scopes.
        const registrar = new McpRegistrar(publicRouter, {
            filter: (procedure, path) => {
                if (path.join(".") === "buckets.credentials") return false;

                const meta = getScopeMeta(procedure);

                return !meta || hasScope(grants, meta);
            },
            interceptors,
        });

        return createMcpHandler(
            async () => {
                const server = new McpServer({ name: "clowder", version });

                await registrar.register(server, { context });

                return server;
            },
            { onerror: logError },
        ).fetch(request);
    };
}
