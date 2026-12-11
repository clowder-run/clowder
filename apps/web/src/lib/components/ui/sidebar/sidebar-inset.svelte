<script lang="ts">
    import { cn, type WithElementRef } from "$lib/utils.js";
    import type { HTMLAttributes } from "svelte/elements";

    let {
        ref = $bindable(null),
        class: className,
        children,
        ...restProps
    }: WithElementRef<HTMLAttributes<HTMLElement>> = $props();
</script>

<main
    bind:this={ref}
    data-slot="sidebar-inset"
    class={cn(
        "relative flex w-full min-w-0 flex-1 flex-col bg-foreground/5 md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:ms-0 md:peer-data-[variant=inset]:rounded-2xl md:peer-data-[variant=inset]:p-1",
        className,
    )}
    {...restProps}
>
    {@render children?.()}
</main>
