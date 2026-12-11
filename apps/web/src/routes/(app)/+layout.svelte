<script lang="ts">
    import { page } from "$app/state";
    import AppShell from "$lib/components/sidebar/app-shell.svelte";
    import AppSidebar from "$lib/components/sidebar/sidebar.svelte";
    import AdminSidebar from "$lib/components/sidebar/admin-sidebar.svelte";
    import ProjectSidebar from "$lib/components/sidebar/project-sidebar.svelte";
    import { isProjectView } from "$lib/components/sidebar/nav-sections";
    import { restoreScroll } from "$lib/components/sidebar/restore-scroll";
    import SearchPalette from "$lib/components/search/search-palette.svelte";

    const { children, data } = $props();

    let scroller = $state<HTMLElement>();

    // The shell scrolls instead of the window, so SvelteKit can't restore its position on back.
    export const snapshot = {
        capture: () => scroller?.scrollTop ?? 0,
        restore: (top: number) => {
            if (scroller) restoreScroll(scroller, top);
        },
    };

    const fullPage = $derived(
        page.route.id === "/(app)/deployments/[deploymentId]" ||
            page.route.id === "/(app)/observability" ||
            page.route.id === "/(app)/observability/services" ||
            page.route.id === "/(app)/observability/logs",
    );
</script>

<AppShell
    {children}
    bind:scroller
    fullWidth={fullPage ||
        page.url.pathname === "/" ||
        page.url.pathname === "/deployments" ||
        page.url.pathname === "/observability" ||
        page.url.pathname.startsWith("/observability/") ||
        page.route.id === "/(app)/projects/[projectId]/metrics"}
    fullHeight={fullPage}
    bleed={page.route.id === "/(app)/projects/[projectId]/canvas"}
>
    {#snippet sidebar()}
        {#if page.url.pathname === "/admin" || page.url.pathname.startsWith("/admin/")}
            <AdminSidebar user={data.user} />
        {:else if isProjectView(page.route.id)}
            <ProjectSidebar user={data.user} />
        {:else}
            <AppSidebar
                user={data.user}
                organizations={data.organizations}
                activeOrganizationId={data.activeOrganizationId}
            />
        {/if}
    {/snippet}
</AppShell>

<SearchPalette />
