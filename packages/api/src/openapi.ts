import { type OpenAPIDocument, OpenAPIGenerator, type OpenAPIV3_1 } from "@orpc/openapi";
import { ValibotToJsonSchemaConverter } from "@orpc/valibot";
import { publicRouter } from "./public-api";
import { appRouter } from "./routers/index";

const generator = new OpenAPIGenerator({
    converters: [new ValibotToJsonSchemaConverter()],
});

function base(title: string, version: string, server: OpenAPIV3_1.ServerObject) {
    const security: OpenAPIV3_1.SecurityRequirementObject[] = [{ apiKey: [] }, { bearerAuth: [] }];

    return {
        info: { title, version },
        servers: [server],
        security,
        components: {
            securitySchemes: {
                apiKey: { type: "apiKey" as const, in: "header" as const, name: "x-api-key" },
                bearerAuth: { type: "http" as const, scheme: "bearer" },
            },
        },
    };
}

/** The REST API's OpenAPI document, served at `/api-reference/spec.json`. */
export function openapiSpec(server: OpenAPIV3_1.ServerObject): Promise<OpenAPIDocument<"3.1.1">> {
    return generator.generate(appRouter, {
        // API keys can't administer the install, manage API keys or SSO, or read the audit log.
        filter: (_procedure, path) =>
            !["admin", "apiKeys", "audit", "oidc"].includes(path[0] ?? ""),
        version: "3.1.1",
        base: base("Clowder API", "1.1.0", server),
    });
}

/** The versioned API's OpenAPI document, served at `/api/v1/openapi.json` and rendered by the docs. */
export function publicOpenapiSpec(
    server: OpenAPIV3_1.ServerObject,
): Promise<OpenAPIDocument<"3.1.1">> {
    return generator.generate(publicRouter, {
        version: "3.1.1",
        base: base("Clowder API", "1.0.0", server),
    });
}
