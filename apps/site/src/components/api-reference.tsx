import "@scalar/api-reference/style.css";
import type { createApiReference } from "@scalar/api-reference";
import type * as PageTree from "fumadocs-core/page-tree";
import { type SerializedPageTree, useFumadocsLoader } from "fumadocs-core/source/client";
import { SidebarItem } from "fumadocs-ui/components/sidebar/base";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { DocsPage } from "fumadocs-ui/layouts/docs/page";
import { useTheme } from "fumadocs-ui/provider/base";
import { type MouseEvent, useEffect, useRef, useSyncExternalStore } from "react";
import { Provider, type ProviderProps } from "@/components/provider";
import type { RepoStats } from "@/lib/shared";
import { docsOptions, sidebarOptions } from "@/lib/layout.shared";

export interface ApiReferenceProps extends ProviderProps {
    tree: SerializedPageTree;
    specUrl: string;
    repoStats: RepoStats | null;
}

function Scalar({ specUrl }: { specUrl: string }) {
    const container = useRef<HTMLDivElement>(null);
    const dark = useTheme().resolvedTheme !== "light";

    useEffect(() => {
        let scalar: ReturnType<typeof createApiReference> | undefined;
        let destroyed = false;

        // Scalar is a Vue app that only runs in the browser.
        void import("@scalar/api-reference").then(({ createApiReference }) => {
            if (destroyed || !container.current) return;

            scalar = createApiReference(container.current, {
                url: specUrl,
                // The docs sidebar lists the operations instead (lib/source.ts), and global.css themes it.
                showSidebar: false,
                defaultOpenAllTags: true,
                showDeveloperTools: "never",
                hideDarkModeToggle: true,
                forceDarkModeState: document.documentElement.classList.contains("dark")
                    ? "dark"
                    : "light",
                withDefaultFonts: false,
                theme: "none",
            });
        });

        return () => {
            destroyed = true;
            scalar?.destroy();
        };
    }, [specUrl]);

    // Scalar reads forceDarkModeState once; after that its mode is just these classes.
    useEffect(() => {
        document.body.classList.toggle("dark-mode", dark);
        document.body.classList.toggle("light-mode", !dark);
    }, [dark]);

    return <div ref={container} />;
}

/** Scalar rewrites the hash to the operation on screen as you scroll, without a hashchange event. */
function subscribeToHash(onChange: () => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;

    function onScroll() {
        clearTimeout(timer);
        timer = setTimeout(onChange, 50);
    }

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("hashchange", onChange);

    return () => {
        clearTimeout(timer);
        window.removeEventListener("scroll", onScroll);
        window.removeEventListener("hashchange", onChange);
    };
}

/**
 * A sidebar link to an operation, active while Scalar shows it. Clicking sets the hash Scalar scrolls to;
 * its anchors have a prefix the browser can't find. Same classes as the docs layout's own links.
 */
function OperationItem({ item }: { item: PageTree.Item }) {
    const hash = useSyncExternalStore(
        subscribeToHash,
        () => decodeURIComponent(window.location.hash),
        () => "",
    );

    const [, anchor] = item.url.split("#");
    // Introduction links to the page itself, which opens on Scalar's introduction.
    const target = anchor ? `#${anchor}` : "#description/introduction";

    function onClick(event: MouseEvent) {
        event.preventDefault();
        window.location.hash = target;
    }

    return (
        <SidebarItem
            href={item.url}
            icon={item.icon}
            active={hash === target || (!anchor && hash === "")}
            onClick={onClick}
            className="relative flex flex-row items-center gap-2 rounded-lg p-2 text-start text-fd-muted-foreground wrap-anywhere transition-colors hover:bg-fd-accent/50 hover:text-fd-accent-foreground/80 hover:transition-none data-[active=true]:bg-fd-primary/10 data-[active=true]:text-fd-primary data-[active=true]:hover:transition-colors [&_svg]:size-4 [&_svg]:shrink-0"
        >
            {item.name}
        </SidebarItem>
    );
}

/**
 * The React island of the API reference: Scalar inside the docs layout.
 */
export function ApiReference({ tree, specUrl, repoStats, ...props }: ApiReferenceProps) {
    const data = useFumadocsLoader({ tree });

    return (
        <Provider {...props}>
            <DocsLayout
                {...docsOptions(repoStats)}
                sidebar={{ ...sidebarOptions(data.tree), components: { Item: OperationItem } }}
                tree={data.tree}
            >
                <DocsPage full breadcrumb={{ enabled: false }} footer={{ enabled: false }}>
                    <Scalar specUrl={specUrl} />
                </DocsPage>
            </DocsLayout>
        </Provider>
    );
}
