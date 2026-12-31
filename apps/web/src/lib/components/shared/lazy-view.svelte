<script lang="ts" generics="T">
    import { Lazy } from "$lib/lazy.svelte";
    import type { Snippet } from "svelte";
    import LazyError from "./lazy-error.svelte";

    // Loads a dialog or tab the first time `when` holds, and keeps it: a dialog closes with its animation.
    let {
        load,
        when = true,
        children,
        pending,
    }: {
        load: () => Promise<{ default: T }>;
        when?: boolean;
        /** Renders the component it's given. */
        children: Snippet<[T]>;
        pending?: Snippet;
    } = $props();

    // The loader is a constant import; a new function on each render changes nothing.
    const view = new Lazy(() => load());

    $effect(() => {
        if (when) view.load();
    });
</script>

{#if view.current}
    {@render children(view.current)}
{:else if when && view.error}
    <LazyError error={view.error} onretry={() => view.retry()} />
{:else if when}
    {@render pending?.()}
{/if}
