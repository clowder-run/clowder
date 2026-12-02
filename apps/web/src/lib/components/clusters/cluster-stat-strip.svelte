<script lang="ts" module>
    import type { Component } from "svelte";

    export type ClusterStat = {
        label: string;
        icon: Component;
        value: string;
        hint: string;
        warning?: boolean;
    };
</script>

<script lang="ts">
    import { cn } from "$lib/utils";

    let { stats }: { stats: ClusterStat[] } = $props();
</script>

<div
    class="grid overflow-hidden rounded-xl border border-border bg-border grid-cols-2 md:grid-cols-4"
>
    {#each stats as stat (stat.label)}
        <div class="min-w-0 bg-card p-4">
            <div
                class="flex items-center gap-2 text-muted-foreground"
            >
                <stat.icon class="size-4" aria-hidden="true" />
                <span class="text-sm">{stat.label}</span>
            </div>
            <p
                class={cn(
                    "mt-3 truncate text-2xl font-semibold",
                    stat.warning && "text-warning-foreground",
                )}
                title={stat.value}
            >
                {stat.value}
            </p>
            <p class="mt-1 text-xs text-muted-foreground">
                {stat.hint}
            </p>
        </div>
    {/each}
</div>
