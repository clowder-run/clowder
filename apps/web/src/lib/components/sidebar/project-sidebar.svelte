<!-- A project's own views, in place of the main sidebar on its canvas and metrics. -->
<script lang="ts">
    import { page } from "$app/state";
    import { projectHref } from "$lib/api/hrefs";
    import { orpc } from "$lib/api/orpc";
    import SearchButton from "$lib/components/search/search-button.svelte";
    import {
        Sidebar,
        SidebarContent,
        SidebarFooter,
        SidebarGroup,
        SidebarGroupContent,
        SidebarGroupLabel,
        SidebarHeader,
        SidebarMenu,
        SidebarMenuButton,
        SidebarMenuItem,
        SidebarRail,
    } from "$lib/components/ui/sidebar";
    import { useSidebar } from "$lib/components/ui/sidebar/context.svelte";
    import ChartColumn from "phosphor-svelte/lib/ChartBarIcon";
    import Network from "phosphor-svelte/lib/TreeStructureIcon";
    import Settings from "phosphor-svelte/lib/GearSixIcon";
    import { createQuery } from "@tanstack/svelte-query";
    import { parseAsBoolean, useQueryState } from "nuqs-svelte";
    import BackToApp from "./back-to-app.svelte";
    import SidebarAppFooter from "./sidebar-footer.svelte";
    import SidebarNavLink from "./sidebar-nav-link.svelte";

    let {
        user,
    }: {
        user: {
            name: string;
            email: string;
            image?: string | null;
            role?: string | null;
        };
    } = $props();

    const sidebar = useSidebar();

    const projectId = $derived(page.params.projectId ?? "");

    const projectQuery = createQuery(() =>
        orpc.projects.getProject.queryOptions({
            input: { projectId },
            enabled: projectId.length > 0,
        }),
    );

    const project = $derived(projectQuery.data);

    // The shell renders the dialog this opens.
    const editProject = useQueryState(
        "editProject",
        parseAsBoolean.withDefault(false),
    );

    const links = $derived([
        {
            title: "Canvas",
            href: projectHref(projectId),
            icon: Network,
        },
        {
            title: "Metrics",
            href: `/projects/${projectId}/metrics`,
            icon: ChartColumn,
        },
    ]);

    function closeNavigation() {
        sidebar.setOpenMobile(false);
    }
</script>

<Sidebar variant="inset" collapsible="icon">
    <SidebarHeader>
        <BackToApp
            subtitle="Exit project"
            onNavigate={closeNavigation}
        />
        <SidebarMenu>
            <SearchButton />
        </SidebarMenu>
    </SidebarHeader>
    <SidebarContent class="overflow-x-hidden">
        <SidebarGroup>
            <SidebarGroupLabel>
                <span class="truncate">
                    {project?.name ?? "Project"}
                </span>
            </SidebarGroupLabel>
            <SidebarGroupContent>
                <SidebarMenu>
                    {#each links as link (link.href)}
                        <SidebarNavLink
                            href={link.href}
                            icon={link.icon}
                            active={page.url.pathname === link.href}
                            tooltip={link.title}
                            onclick={closeNavigation}
                        >
                            {link.title}
                        </SidebarNavLink>
                    {/each}
                    {#if project && !project.isInternal}
                        <SidebarMenuItem>
                            <SidebarMenuButton
                                tooltipContent="Project settings"
                                isActive={editProject.current}
                                onclick={() => {
                                    closeNavigation();
                                    void editProject.set(true);
                                }}
                            >
                                <Settings aria-hidden="true" />
                                <span>Project settings</span>
                            </SidebarMenuButton>
                        </SidebarMenuItem>
                    {/if}
                </SidebarMenu>
            </SidebarGroupContent>
        </SidebarGroup>
    </SidebarContent>
    <SidebarFooter>
        <SidebarAppFooter {user} />
    </SidebarFooter>
    <SidebarRail />
</Sidebar>
