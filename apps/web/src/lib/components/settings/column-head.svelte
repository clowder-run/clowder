<script lang="ts">
    import { TableHead } from "$lib/components/ui/table";
    import type { Component } from "svelte";

    let {
        icon: Icon,
        label,
        class: className,
    }: { icon: Component; label: string; class?: string } = $props();
</script>

<TableHead class={className}>
    <span class="inline-flex items-center gap-1.5">
        <Icon class="size-3.5 opacity-70" aria-hidden="true" />
        {label}
    </span>
</TableHead>
