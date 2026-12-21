import { getCollection } from "astro:content";
import * as icons from "@phosphor-icons/react/ssr";
import type { Icon } from "@phosphor-icons/react";
import type * as PageTree from "fumadocs-core/page-tree";
import { type LoaderPlugin, llms, loader } from "fumadocs-core/source";
import { toFumadocsSource } from "@fumadocs/astro/source";
import { createElement } from "react";
import { BucketIcon } from "@/components/bucket-icon";
import { methodColor, operations } from "./api-reference";
import { apiReferenceRoute, docsRoute } from "./shared";

type IconName = Extract<keyof typeof icons, `${string}Icon`>;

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
        icon: createElement(icons.BracketsCurlyIcon, { weight: "bold" }),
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
        // `icon` in frontmatter or meta.json is a Phosphor name, e.g. `icon: Rocket`, or `Bucket`.
        icon(name) {
            if (!name) return;

            if (name === "Bucket") return createElement(BucketIcon);

            // SAFETY: a name Phosphor doesn't export reads as undefined and throws below.
            const icon: Icon | undefined = icons[`${name}Icon` as IconName];

            if (!icon) throw new Error(`Unknown Phosphor icon "${name}"`);

            return createElement(icon, { weight: "bold" });
        },
    },
);

export const docsLlms = llms(source, {
    renderPage: async (page) => `# ${page.data.title} (${page.url})

${await page.data.getText("processed")}`,
});
