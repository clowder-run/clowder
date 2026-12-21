<script lang="ts">
    import type { HTMLAttributes } from "svelte/elements";
    import { cn, type WithElementRef } from "$lib/utils";
    import {
        type AlertVariants,
        alertVariants,
    } from "./alert-variants";

    let {
        ref = $bindable(null),
        class: className,
        variant = "default",
        children,
        ...restProps
    }: WithElementRef<HTMLAttributes<HTMLDivElement>> & {
        variant?: AlertVariants["variant"];
    } = $props();
</script>

<div
    bind:this={ref}
    class={cn(alertVariants({ variant }), className)}
    data-slot="alert"
    role="alert"
    {...restProps}
>
    {@render children?.()}
</div>
