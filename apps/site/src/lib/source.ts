import { getCollection } from "astro:content";
import type * as PageTree from "fumadocs-core/page-tree";
import { type LoaderPlugin, llms, loader } from "fumadocs-core/source";
import { toFumadocsSource } from "@fumadocs/astro/source";
import { createElement } from "react";
import codeBraces from "$lib/lunicons/CodeBracesIcon.svelte?raw";
import { lunicon } from "@/components/lunicon";
import { methodColor, operations } from "./api-reference";
import { apiReferenceRoute, docsRoute } from "./shared";

const icons = import.meta.glob<string>("$lib/lunicons/*.svelte", {
    query: "?raw",
    import: "default",
    eager: true,
});

const iconFiles = new Map(
    Object.entries(icons).map(([path, file]) => [
        path.replace(/^.*\/(\w+)Icon\.svelte$/, "$1"),
        file,
    ]),
);

/**
 * Adds the API reference to the page tree as a sidebar tab next to the guide, listing every operation
 * under its tag. Each links to its anchor on the page, e.g. `#tag/s3-connections/GET/s3-connections`.
 */
function apiReference(): LoaderPlugin {
    const groups = new Map<string, PageTree.Item[]>();

    for (const { tag, method, summary, anchor } of operations)
        groups.set(tag, [
            ...(groups.get(tag) ?? []),
            {
                type: "page",
                name: createElement(
                    "span",
                    { className: "flex flex-1 items-center gap-2" },
                    summary,
                    createElement(
                        "span",
                        { className: `ms-auto shrink-0 font-mono text-xs ${methodColor(method)}` },
                        method,
                    ),
                ),
                url: `${apiReferenceRoute}#${anchor}`,
            },
        ]);

    const folder: PageTree.Folder = {
        type: "folder",
        name: "API reference",
        root: true,
        icon: createElement(lunicon(codeBraces)),
        children: [
            // Plain, so /docs/api itself is in the tree and opens this tab.
            { type: "page", name: "Introduction", url: apiReferenceRoute },
            ...[...groups].flatMap(([tag, items]): PageTree.Node[] => [
                { type: "separator", name: tag },
                ...items,
            ]),
        ],
    };

    return {
        name: "clowder:api-reference",
        transformPageTree: {
            root: (node) => ({ ...node, children: [...node.children, folder] }),
        },
    };
}

export const source = loader(
    {
        docs: toFumadocsSource(await getCollection("docs"), await getCollection("meta")),
    },
    {
        baseUrl: docsRoute,
        plugins: [apiReference()],
        // `icon` in frontmatter or meta.json is a file in the web app's lib/lunicons, e.g. `icon: Rocket`.
        icon(name) {
            if (!name) return;

            const file = iconFiles.get(name);

            if (!file) throw new Error(`Unknown Lunicon "${name}"`);

            return createElement(lunicon(file));
        },
    },
);

export const docsLlms = llms(source, {
    renderPage: async (page) => `# ${page.data.title} (${page.url})

${await page.data.getText("processed")}`,
});
