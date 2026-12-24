<!-- One cell of a heatmap table. -->
<script lang="ts">
    import type { Snippet } from "svelte";
    import TileDetails from "./tile-details.svelte";

    let {
        label,
        fill,
        align,
        children,
        details,
    }: {
        /** The whole tile in words, for whoever can't see its shade. */
        label: string;
        fill: string;
        align?: "start" | "center" | "end";
        children?: Snippet;
        details: Snippet;
    } = $props();
</script>

<!-- Focusable, so the details aren't only for a pointer. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<td
    tabindex="0"
    aria-label={label}
    class="group relative h-8 rounded-sm p-0 outline-none hover:z-10 hover:ring-2 hover:ring-primary focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-primary"
    style:background={fill}
>
    {@render children?.()}
    <TileDetails {align}>{@render details()}</TileDetails>
</td>
