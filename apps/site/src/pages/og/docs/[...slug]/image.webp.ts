import type { APIRoute, GetStaticPaths, InferGetStaticPropsType } from "astro";
import { type OGImageProps, ogImage } from "@/components/og-image";
import { source } from "@/lib/source";

export const prerender = true;

export const getStaticPaths = (() => [
    ...source.getPages().map((page) => ({
        params: { slug: decodeURI(page.slugs.join("/")) || undefined },
        props: {
            title: page.data.title,
            description: page.data.description,
        } satisfies OGImageProps,
    })),
    // The API reference (pages/docs/api.astro), outside the docs source.
    {
        params: { slug: "api" },
        props: {
            title: "API reference",
            description: "Manage Clowder over REST with an API key",
        } satisfies OGImageProps,
    },
]) satisfies GetStaticPaths;

export const GET: APIRoute<InferGetStaticPropsType<typeof getStaticPaths>> = ({ props }) =>
    ogImage(props);
