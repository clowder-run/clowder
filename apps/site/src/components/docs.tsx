import { type SerializedPageTree, useFumadocsLoader } from "fumadocs-core/source/client";
import type { TOCItemType } from "fumadocs-core/toc";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import {
    DocsDescription,
    DocsPage,
    DocsTitle,
    MarkdownCopyButton,
    ViewOptionsPopover,
} from "fumadocs-ui/layouts/docs/page";
import { buttonVariants } from "$lib/components/ui/button/button-variants";
import { Provider, type ProviderProps } from "@/components/provider";
import type { RepoStats } from "@/lib/shared";
import { docsOptions, sidebarOptions } from "@/lib/layout.shared";

export interface DocsProps extends ProviderProps {
    tree: SerializedPageTree;
    title: string;
    description?: string;
    toc: TOCItemType[];
    markdownUrl: string;
    githubUrl: string;
    repoStats: RepoStats | null;
}

// The web app's button over Fumadocs' own, whose icons are dimmed.
const pageAction = buttonVariants({
    variant: "outline",
    size: "sm",
    class: "[&_svg]:text-current",
});

/**
 * The React island of docs pages, the content is passed as children.
 */
export function Docs({
    tree,
    title,
    description,
    toc,
    markdownUrl,
    githubUrl,
    repoStats,
    children,
    ...props
}: DocsProps) {
    const data = useFumadocsLoader({ tree });

    return (
        <Provider {...props}>
            <DocsLayout
                {...docsOptions(repoStats)}
                sidebar={sidebarOptions(data.tree)}
                tree={data.tree}
            >
                <DocsPage toc={toc}>
                    <div className="flex flex-wrap justify-between gap-x-4 border-b">
                        <div className="flex-1 basis-80">
                            <DocsTitle>{title}</DocsTitle>
                            <DocsDescription>{description}</DocsDescription>
                        </div>
                        <div className="flex shrink-0 flex-row gap-2 items-center -mt-4 pb-6">
                            <MarkdownCopyButton markdownUrl={markdownUrl} className={pageAction} />
                            <ViewOptionsPopover
                                markdownUrl={markdownUrl}
                                githubUrl={githubUrl}
                                className={pageAction}
                            />
                        </div>
                    </div>
                    {children}
                </DocsPage>
            </DocsLayout>
        </Provider>
    );
}
