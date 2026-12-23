<!-- Logs stacked on top of an open panel. Sits higher and 24px narrower than that panel, which drops
     down behind it so its left and top edges stay visible, like Railway. -->
<script lang="ts">
    import type { Snippet } from "svelte";
    import { cubicOut, expoOut } from "svelte/easing";
    import { prefersReducedMotion } from "svelte/motion";
    import { fly } from "svelte/transition";

    let {
        label,
        width,
        inset,
        full,
        children,
    }: {
        label: string;
        /** Pixel width of the panel below. */
        width: number;
        inset: boolean;
        full: boolean;
        children: Snippet;
    } = $props();
</script>

<aside
    class={[
        "absolute right-0 bottom-0 z-20 flex translate-x-(--panel-shift) flex-col overflow-hidden border-border bg-card shadow-xl/15 transition-[top] duration-300",
        full ? "top-0" : "top-6",
        !inset && "rounded-tl-xl border-t border-l",
    ]}
    style:width="{width - 24}px"
    aria-label={label}
    in:fly|global={{
        x: width * 0.2,
        duration: prefersReducedMotion.current ? 0 : 400,
        easing: expoOut,
    }}
    out:fly|global={{
        x: width * 0.2,
        duration: prefersReducedMotion.current ? 0 : 250,
        easing: cubicOut,
    }}
>
    {@render children()}
</aside>
