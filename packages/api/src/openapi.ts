import { type OpenAPIDocument, OpenAPIGenerator, type OpenAPIV3_1 } from "@orpc/openapi";
import { ValibotToJsonSchemaConverter } from "@orpc/valibot";
import { publicRouter } from "./public-api";
import { appRouter } from "./routers/index";

const generator = new OpenAPIGenerator({
    converters: [new ValibotToJsonSchemaConverter()],
});

function base(title: string, version: string, server: OpenAPIV3_1.ServerObject) {
    return {
        info: { title, version },
        servers: [server],
        security: [{ apiKey: [] }],
        components: {
            securitySchemes: {
                apiKey: { type: "apiKey" as const, in: "header" as const, name: "x-api-key" },
            },
        },
    };
}

/** The REST API's OpenAPI document, served at `/api-reference/spec.json` and rendered by the docs. */
export function openapiSpec(server: OpenAPIV3_1.ServerObject): Promise<OpenAPIDocument<"3.1.1">> {
    return generator.generate(appRouter, {
        // API keys can't manage single sign-on; see the oidc router.
        filter: (_procedure, path) => path[0] !== "oidc",
        version: "3.1.1",
        base: base("Clowder API", "1.1.0", server),
    });
}

/** The versioned API's OpenAPI document, served at `/api/v1/openapi.json`. */
export function publicOpenapiSpec(
    server: OpenAPIV3_1.ServerObject,
): Promise<OpenAPIDocument<"3.1.1">> {
    return generator.generate(publicRouter, {
        version: "3.1.1",
        base: base("Clowder API", "1.0.0", server),
    });
}
