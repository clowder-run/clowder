<script lang="ts">
    import CanvasPage from "$lib/../routes/(app)/projects/[projectId]/canvas/+page.svelte";
    import AppShell from "$lib/components/sidebar/app-shell.svelte";
    import ProjectSidebar from "$lib/components/sidebar/project-sidebar.svelte";
    import { QueryClientProvider } from "@tanstack/svelte-query";
    import { NuqsCustomAdapter } from "nuqs-svelte/adapters/custom";
    import IconContext from "phosphor-svelte/lib/IconContext";
    import { queryClient } from "./api";
    import { page } from "./app-state.svelte";
    import { url } from "./url.svelte";
    import MetricsPage from "$lib/../routes/(app)/projects/[projectId]/metrics/+page.svelte";

    // The dashboard as it runs at /projects/shop: the app's own shell, sidebar and project pages,
    // drawn at the 1280×760 hero.astro scales to its frame. Its URL state lives in memory, so the story
    // changes it without touching the page's address.

    let { root = $bindable() }: { root?: HTMLElement } = $props();

    // nuqs builds each update from the snapshot, which would otherwise be the page's own URL.
    const adapter = {
        searchParams: () => url.search,
        getSearchParamsSnapshot: () =>
            new URLSearchParams(url.search),
        updateUrl: (search: URLSearchParams) =>
            (url.search = new URLSearchParams(search)),
    };

    const user = { name: "Ada Lovelace", email: "ada@example.com" };
</script>

<!-- aria-hidden: hero.astro describes the story in sr-only text; keeping the markup out of
     inert lets visitors select real text inside the preview while recorder.ts strips interactivity.
     data-shards-ui-portal: dialogs, menus and toasts portal here instead of to <body>. -->
<div
    bind:this={root}
    class="hero-dashboard relative h-[760px] w-[1280px] overflow-hidden"
    aria-hidden="true"
    data-shards-ui-portal
>
    <!-- The web app's root layout icon defaults (apps/web/src/routes/+layout.svelte). -->
    <IconContext
        values={{
            weight: "bold",
            size: 24,
            "aria-hidden": "true",
        }}
    >
        <NuqsCustomAdapter {adapter}>
            <QueryClientProvider client={queryClient}>
                <AppShell
                    bleed={page.route.id?.endsWith("canvas")}
                    fullWidth
                >
                    {#snippet sidebar()}
                        <ProjectSidebar {user} />
                    {/snippet}
                    {#if page.route.id?.endsWith("metrics")}
                        <MetricsPage />
                    {:else}
                        <CanvasPage />
                    {/if}
                </AppShell>
            </QueryClientProvider>
        </NuqsCustomAdapter>
    </IconContext>
</div>

<style>
    /* The shell sizes itself to the viewport; here the viewport is the frame. */
    .hero-dashboard {
        contain: layout;
    }

    .hero-dashboard :global(.h-dvh),
    .hero-dashboard :global([data-slot="sidebar-container"]) {
        height: 100%;
        min-height: 0;
    }

    /* Nothing to resize in a dashboard the story drives. */
    .hero-dashboard :global([role="separator"][tabindex]) {
        display: none;
    }

    /* Side handles sit at the middle of the 144px card body, not of the card with its trays, so cards in a row connect straight.
       3px is half a handle, which centers it. */
    .hero-dashboard :global(.svelte-flow__handle) {
        inset: auto;
        top: calc(var(--handle-y) - 3px);
        left: calc(var(--handle-x) - 3px);
        transform: none;
        --handle-x: 50%;
        --handle-y: 72px;
    }

    .hero-dashboard :global(.svelte-flow__handle-top) {
        --handle-y: 0%;
    }

    .hero-dashboard :global(.svelte-flow__handle-right) {
        --handle-x: 100%;
    }

    .hero-dashboard :global(.svelte-flow__handle-bottom) {
        --handle-y: 100%;
    }

    .hero-dashboard :global(.svelte-flow__handle-left) {
        --handle-x: 0%;
    }
</style>
