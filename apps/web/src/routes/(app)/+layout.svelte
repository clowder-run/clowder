<script lang="ts">
    import { page } from "$app/state";
    import { Lazy } from "$lib/lazy.svelte";
    import LazyError from "$lib/components/shared/lazy-error.svelte";
    import AppProviders from "$lib/components/app-providers.svelte";
    import AppShell from "$lib/components/sidebar/app-shell.svelte";
    import AppSidebar from "$lib/components/sidebar/sidebar.svelte";
    import { isProjectView } from "$lib/components/sidebar/nav-sections";
    import { restoreScroll } from "$lib/components/sidebar/restore-scroll";
    import SearchPaletteHost from "$lib/components/search/search-palette-host.svelte";

    const { children, data } = $props();

    let scroller = $state<HTMLElement>();

    // The shell scrolls instead of the window, so SvelteKit can't restore its position on back.
    export const snapshot = {
        capture: () => scroller?.scrollTop ?? 0,
        restore: (top: number) => {
            if (scroller) restoreScroll(scroller, top);
        },
    };

    const isAdminRoute = $derived(
        page.url.pathname === "/admin" ||
            page.url.pathname.startsWith("/admin/"),
    );

    const isProjectRoute = $derived(isProjectView(page.route.id));

    const adminSidebar = new Lazy(
        () => import("$lib/components/sidebar/admin-sidebar.svelte"),
    );

    const projectSidebar = new Lazy(
        () =>
            import("$lib/components/sidebar/project-sidebar.svelte"),
    );

    $effect(() => {
        if (isAdminRoute) adminSidebar.load();
    });

    $effect(() => {
        if (isProjectRoute) projectSidebar.load();
    });

    const fullPage = $derived(
        page.route.id === "/(app)/deployments/[deploymentId]" ||
            page.route.id === "/(app)/observability" ||
            page.route.id === "/(app)/observability/services" ||
            page.route.id === "/(app)/observability/logs",
    );
</script>

<AppProviders>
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
        bleed={page.route.id ===
            "/(app)/projects/[projectId]/canvas" ||
            page.route.id ===
                "/(app)/clusters/[clusterId]/services/[resourceId]"}
    >
        {#snippet sidebar()}
            {#if isAdminRoute}
                {#if adminSidebar.error}
                    <LazyError
                        error={adminSidebar.error}
                        onretry={() => adminSidebar.retry()}
                    />
                {:else if adminSidebar.current}
                    <adminSidebar.current user={data.user} />
                {/if}
            {:else if isProjectRoute}
                {#if projectSidebar.error}
                    <LazyError
                        error={projectSidebar.error}
                        onretry={() => projectSidebar.retry()}
                    />
                {:else if projectSidebar.current}
                    <projectSidebar.current user={data.user} />
                {/if}
            {:else}
                <AppSidebar
                    user={data.user}
                    organizations={data.organizations}
                    activeOrganizationId={data.activeOrganizationId}
                />
            {/if}
        {/snippet}
    </AppShell>

    <SearchPaletteHost />
</AppProviders>
