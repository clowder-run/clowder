import { publicOpenapiSpec } from "@clowder/api/openapi";
import { json, type RequestHandler } from "@sveltejs/kit";

export const GET: RequestHandler = async ({ url }) =>
    json(await publicOpenapiSpec({ url: `${url.origin}/api/v1` }));
