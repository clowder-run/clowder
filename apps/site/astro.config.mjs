// @ts-check
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import fumadocs from "@fumadocs/astro";
import svelte from "@astrojs/svelte";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** A path inside the web app, whose Svelte components the landing page's hero renders. */
const web = (/** @type {string} */ path) =>
    fileURLToPath(new URL(`../web/${path}`, import.meta.url));

/** A path inside this site. */
const site = (/** @type {string} */ path) => fileURLToPath(new URL(path, import.meta.url));

/** Reads width and height from a local WebP or PNG in public/ so docs images never cause CLS. */
function imageDimensions(/** @type {string} */ url) {
    if (!url.startsWith("/")) return null;

    const file = site(`public${url}`);

    if (!existsSync(file)) return null;

    const buf = readFileSync(file);

    // PNG: 8-byte signature + IHDR chunk (width at 16, height at 20).
    if (
        buf.length >= 24 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47
    )
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };

    // WebP: RIFF....WEBP followed by VP8X, VP8L, or VP8.
    if (
        buf.length >= 30 &&
        buf.toString("ascii", 0, 4) === "RIFF" &&
        buf.toString("ascii", 8, 12) === "WEBP"
    ) {
        const chunk = buf.toString("ascii", 12, 16);

        if (chunk === "VP8X")
            return {
                width: 1 + buf.readUIntLE(24, 3),
                height: 1 + buf.readUIntLE(27, 3),
            };

        if (chunk === "VP8L") {
            const bits = buf.readUInt32LE(21);

            return {
                width: 1 + (bits & 0x3fff),
                height: 1 + ((bits >> 14) & 0x3fff),
            };
        }

        if (chunk === "VP8 ")
            return {
                width: buf.readUInt16LE(26) & 0x3fff,
                height: buf.readUInt16LE(28) & 0x3fff,
            };
    }

    return null;
}

/** Set by scripts/capture-hero.mjs: adds the page where the live dashboard plays the hero's story, to record it. */
const capture = process.env.HERO_CAPTURE === "1";

export default defineConfig({
    site: "https://clowder.run",
    // The capture script saves only linked stylesheets; in production, inline CSS avoids render-blocking requests.
    build: { inlineStylesheets: capture ? "never" : "always" },
    integrations: [
        // The landing page's feature cards render the web app's own Svelte components (apps/web/src/lib).
        svelte(),
        {
            name: "hero-capture",
            hooks: {
                "astro:config:setup": ({ injectRoute }) => {
                    if (capture)
                        injectRoute({
                            pattern: "/hero-capture",
                            entrypoint: "./src/components/hero/capture.astro",
                        });
                },
            },
        },
        fumadocs({
            components: "./src/components/mdx.tsx",
            includeProcessedMarkdown: true,
            mdastPlugins: (plugins) => [
                ...plugins,
                {
                    // Sätteri drops the code fence meta (`title="..."`) on its way to hast, so pass it as the
                    // `metastring` property, which Fumadocs' rehype-code reads.
                    name: "code-meta",
                    code(node, ctx) {
                        if (!node.meta) return;
                        ctx.setProperty(node, "data", {
                            ...node.data,
                            hProperties: { metastring: node.meta },
                        });
                    },
                },
                // Astro renders Markdown images outside the React island, where the `img` MDX component
                // never applies, so turn each into `<ImageZoom>`, which the island renders.
                () => {
                    // A page's first image is often on its first screen, where lazy loading delays it.
                    let first = true;

                    return {
                        name: "image-zoom",
                        image(node, ctx) {
                            const dims = imageDimensions(node.url);

                            /** @type {{ type: "mdxJsxAttribute"; name: string; value: string }[]} */
                            const attributes = [
                                { type: "mdxJsxAttribute", name: "src", value: node.url },
                                { type: "mdxJsxAttribute", name: "alt", value: node.alt ?? "" },
                                {
                                    type: "mdxJsxAttribute",
                                    name: "loading",
                                    value: first ? "eager" : "lazy",
                                },
                                { type: "mdxJsxAttribute", name: "decoding", value: "async" },
                            ];

                            first = false;

                            if (dims) {
                                attributes.push(
                                    {
                                        type: "mdxJsxAttribute",
                                        name: "width",
                                        value: String(dims.width),
                                    },
                                    {
                                        type: "mdxJsxAttribute",
                                        name: "height",
                                        value: String(dims.height),
                                    },
                                );
                            }

                            ctx.replaceNode(node, {
                                type: "mdxJsxTextElement",
                                name: "ImageZoom",
                                children: [],
                                attributes,
                            });
                        },
                    };
                },
            ],
        }),
    ],
    vite: {
        plugins: [
            tailwindcss(),
            {
                // The hero renders the web app's route pages, whose <svelte:head> would retitle the page.
                name: "hero-no-head",
                enforce: "pre",
                transform(code, id) {
                    if (!id.includes("/apps/web/src/routes/") || !id.endsWith(".svelte")) return;

                    return code.replace(/<svelte:head>[\s\S]*?<\/svelte:head>/g, "");
                },
            },
        ],
        // What the web app's Vite config defines, for its components the site renders.
        define: {
            __APP_VERSION__: JSON.stringify(
                JSON.parse(readFileSync(web("package.json"), "utf8")).version,
            ),
            __GIT_COMMIT__: "null",
        },
        // fumadocs-ui (aliased to @fumadocs/base-ui) components import their own CSS, which Node can't load unbundled.
        resolve: {
            noExternal: ["fumadocs-ui", "@fumadocs/base-ui"],
            alias: [
                ...(capture
                    ? [
                          {
                              find: /^.*\/canvas-chart\.svelte$/,
                              replacement: site("src/components/hero/capture-chart.svelte"),
                          },
                          {
                              find: /^.*\/canvas-dots\.svelte$/,
                              replacement: site("src/components/hero/capture-dots.svelte"),
                          },
                          {
                              find: /^@xyflow\/svelte$/,
                              replacement: web("node_modules/@xyflow/svelte/dist/lib/index.js"),
                          },
                          {
                              find: "@tanstack/charts/svelte",
                              replacement: web(
                                  "node_modules/@tanstack/charts/dist/svelte/index.js",
                              ),
                          },
                      ]
                    : []),
                // The hero runs the dashboard's own components against a scripted API (src/components/hero).
                { find: "$lib/api/orpc", replacement: site("src/components/hero/api.ts") },
                // Only the canvas panel's panel-size.svelte.ts imports this name.
                {
                    find: /^\.\/panel-width$/,
                    replacement: site("src/components/hero/panel-width.ts"),
                },
                {
                    find: "$app/state",
                    replacement: site("src/components/hero/app-state.svelte.ts"),
                },
                {
                    find: "$app/navigation",
                    replacement: site("src/components/hero/app-navigation.ts"),
                },
                {
                    find: "$app/environment",
                    replacement: site("src/components/hero/app-environment.ts"),
                },
                {
                    find: /^\$lib\/components\/ui\/skeleton$/,
                    replacement: site("src/components/hero/stubs/skeleton.ts"),
                },
                {
                    find: "$lib/api/auth-client",
                    replacement: site("src/components/hero/stubs/auth-client.ts"),
                },
                { find: "$lib", replacement: web("src/lib") },
                // Fumadocs' own icons.
                { find: "lucide-react", replacement: site("src/components/lucide-react.ts") },
                // The web app's copy: the site's would be a second one, whose context the app's components can't see.
                {
                    find: "nuqs-svelte/adapters/custom",
                    replacement: web("node_modules/nuqs-svelte/dist/adapters/custom.js"),
                },
            ],
            // One copy for the site and the web app's components: both packages share state through Svelte context.
            dedupe: ["svelte", "@tanstack/svelte-query"],
        },
    },
});
