import type { APIRoute } from "astro";
import { createFromSource } from "fumadocs-core/search/server";
import { source } from "@/lib/source";

const server = createFromSource(source, {
    // https://docs.orama.com/docs/orama-js/supported-languages
    language: "english",
    // Results come by relevance, never by a field, so the index leaves out what sorting by one needs.
    sort: { enabled: false },
});

export const GET: APIRoute = () => server.staticGET();
