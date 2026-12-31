<script lang="ts">
    import { browser } from "$app/environment";
    import { page } from "$app/state";
    import { createQueryClient, queryClient } from "$lib/api/orpc";
    import {
        hydrate,
        QueryClientProvider,
    } from "@tanstack/svelte-query";
    import { SvelteQueryDevtools } from "@tanstack/svelte-query-devtools";
    import { NuqsAdapter } from "nuqs-svelte/adapters/svelte-kit";
    import ClowderFavicon from "$lib/components/clowder-favicon.svelte";
    import "../app.css";

    const { children } = $props();

    // Server renders share this module, so each one gets its own cache.
    const client = browser ? queryClient : createQueryClient();

    // Hydrate prefetched page data synchronously for SSR and initial mount, then on navigations.
    let lastHydratedState = page.data.dehydratedState;

    if (lastHydratedState) hydrate(client, lastHydratedState);

    $effect(() => {
        const nextState = page.data.dehydratedState;

        if (nextState && nextState !== lastHydratedState) {
            lastHydratedState = nextState;
            hydrate(client, nextState);
        }
    });

    // Chrome rings a clicked button as soon as an unmodified key like Escape is pressed, so such a key drops click focus instead.
    const navigationKeys = new Set([
        "Tab",
        "Enter",
        " ",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
    ]);

    let pointer = false;

    let clicked: EventTarget | null = null;
</script>

<svelte:window
    onpointerdown={() => (pointer = true)}
    onpointerup={() => (pointer = false)}
    onfocusin={(event) => (clicked = pointer ? event.target : null)}
    onkeydown={(event) => {
        if (
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            navigationKeys.has(event.key) ||
            !(clicked instanceof HTMLElement) ||
            clicked !== document.activeElement ||
            clicked.matches(
                "input, textarea, select, [contenteditable]",
            )
        )
            return;

        clicked.blur();
    }}
/>

<ClowderFavicon />

<QueryClientProvider {client}>
    <NuqsAdapter>
        {@render children()}
    </NuqsAdapter>
    <SvelteQueryDevtools />
</QueryClientProvider>
