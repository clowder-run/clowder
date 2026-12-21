<script lang="ts">
    import type { Snippet } from "svelte";
    import type { HTMLAttributes } from "svelte/elements";
    import { cn } from "$lib/utils";
    import { tableVariants } from "./table-variants";

    export type TableVariant = "default" | "card";

    interface Props extends HTMLAttributes<HTMLTableElement> {
        children?: Snippet;
        variant?: TableVariant;
    }

    let {
        class: className,
        variant = "default",
        children,
        ...restProps
    }: Props = $props();
</script>

<div
    class={tableVariants({ variant })}
    data-slot="table-container"
    data-variant={variant}
>
    <table
        class={cn("w-full caption-bottom text-sm", className)}
        data-slot="table"
        {...restProps}
    >
        {@render children?.()}
    </table>
</div>
