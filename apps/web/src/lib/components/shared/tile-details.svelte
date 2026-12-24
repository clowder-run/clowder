<!-- What a tile shows on hover or focus. The tile is `group relative` and has the same text as its label. -->
<script lang="ts">
    import type { Snippet } from "svelte";

    let {
        align = "center",
        children,
    }: {
        /** The side it lines up with; near the page's edge, the one that keeps it on the page. */
        align?: "start" | "center" | "end";
        children: Snippet;
    } = $props();
</script>

<span
    class={[
        "pointer-events-none invisible absolute bottom-full z-10 mb-1.5 w-max max-w-52 rounded-md border bg-popover px-2.5 py-1.5 text-start text-xs leading-4 font-normal text-muted-foreground shadow-md/5 group-hover:visible group-focus-visible:visible",
        {
            start: "start-0",
            center: "start-1/2 -translate-x-1/2",
            end: "end-0",
        }[align],
    ]}
    aria-hidden="true"
>
    {@render children()}
</span>
