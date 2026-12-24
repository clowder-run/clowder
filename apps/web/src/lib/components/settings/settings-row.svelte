<script lang="ts">
    import type { Snippet } from "svelte";

    let { label, children }: { label: string; children: Snippet } =
        $props();
</script>

<li
    class="flex min-h-11 items-center justify-between gap-3 px-3.5 py-1.5"
>
    <span class="shrink-0 text-muted-foreground">{label}</span>
    <span class="flex min-w-0 items-center gap-2">
        {@render children()}
    </span>
</li>
