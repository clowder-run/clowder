import type * as PageTree from "fumadocs-core/page-tree";
import { type SerializedPageTree, useFumadocsLoader } from "fumadocs-core/source/client";
import { AnchorProvider, type TOCItemType, useActiveAnchor } from "fumadocs-core/toc";
import { SidebarItem } from "fumadocs-ui/components/sidebar/base";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { DocsPage } from "fumadocs-ui/layouts/docs/page";
import { Provider, type ProviderProps } from "@/components/provider";
import type { RepoStats } from "@/lib/shared";
import { docsOptions, sidebarOptions } from "@/lib/layout.shared";

export interface ApiReferenceProps extends ProviderProps {
    tree: SerializedPageTree;
    /** The introduction and every operation, for the sidebar to follow the one on screen. */
    toc: TOCItemType[];
    repoStats: RepoStats | null;
}

/** A sidebar link to an operation, active while it's on screen. Same classes as the docs layout's own links. */
function OperationItem({ item }: { item: PageTree.Item }) {
    const active = useActiveAnchor();
    const [, anchor] = item.url.split("#");

    return (
        <SidebarItem
            href={item.url}
            icon={item.icon}
            // Introduction links to the page itself.
            active={active === (anchor ?? "introduction")}
            className="relative flex flex-row items-center gap-2 rounded-lg p-2 text-start text-fd-muted-foreground wrap-anywhere transition-colors hover:bg-fd-accent/50 hover:text-fd-accent-foreground/80 hover:transition-none data-[active=true]:bg-fd-primary/10 data-[active=true]:text-fd-primary data-[active=true]:hover:transition-colors [&_svg]:size-4 [&_svg]:shrink-0"
        >
            {item.name}
        </SidebarItem>
    );
}

/** The React island of the API reference: the docs layout, with the page itself passed as children. */
export function ApiReference({ tree, toc, repoStats, children, ...props }: ApiReferenceProps) {
    const data = useFumadocsLoader({ tree });

    return (
        <Provider {...props}>
            <AnchorProvider toc={toc} single>
                <DocsLayout
                    {...docsOptions(repoStats)}
                    sidebar={{ ...sidebarOptions(data.tree), components: { Item: OperationItem } }}
                    tree={data.tree}
                >
                    <DocsPage full breadcrumb={{ enabled: false }} footer={{ enabled: false }}>
                        {children}
                    </DocsPage>
                </DocsLayout>
            </AnchorProvider>
        </Provider>
    );
}
