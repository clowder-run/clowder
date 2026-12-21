import type * as PageTree from "fumadocs-core/page-tree";
import { SidebarTabsDropdown } from "fumadocs-ui/components/sidebar/tabs/dropdown";
import type { DocsLayoutProps } from "fumadocs-ui/layouts/docs";
import { type BaseLayoutProps, getLayoutTabs } from "fumadocs-ui/layouts/shared";
import { buttonVariants } from "$lib/components/ui/button/button-variants";
import { GithubRepo } from "@/components/github-repo";
import type { RepoStats } from "./shared";
import { docsRoute } from "./shared";

/** The site's header has the logo, search and theme switch, so the docs leave them out. */
export function docsOptions(repoStats: RepoStats | null): BaseLayoutProps {
    return {
        nav: { title: "Docs", url: docsRoute },
        searchToggle: { enabled: false },
        themeSwitch: { enabled: false },
        links: [
            {
                type: "custom",
                children: <GithubRepo stats={repoStats} />,
            },
        ],
    };
}

/** The section dropdown as the web app's button: Fumadocs' own copy of it takes no class. */
export function sidebarOptions(tree: PageTree.Root): DocsLayoutProps["sidebar"] {
    return {
        tabs: false,
        banner: (
            <SidebarTabsDropdown
                options={getLayoutTabs(tree)}
                className={buttonVariants({
                    variant: "outline",
                    size: "lg",
                    class: "justify-start [&>svg]:ms-auto max-md:h-auto max-md:py-2 max-md:whitespace-normal",
                })}
            />
        ),
    };
}
