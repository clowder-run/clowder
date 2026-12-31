<script lang="ts">
    import { percent } from "$lib/observability";

    let {
        rows,
        max = 100,
        format = percent,
        empty = "No machines reporting",
        hoveredMachine = $bindable(),
    }: {
        /** Already sorted, highest first; `value` is a percent unless `format` says otherwise. */
        rows: {
            key: string;
            label: string;
            value: number;
            color: string;
        }[];
        /** The value that fills a bar. */
        max?: number;
        format?: (value: number) => string;
        empty?: string;
        /** Rows only react to the pointer when this is bound. */
        hoveredMachine?: string;
    } = $props();
</script>

{#if rows.length}
    <ul class="space-y-2.5">
        {#each rows as row (row.key)}
            <li
                class="space-y-1 text-sm"
                style:opacity={hoveredMachine &&
                hoveredMachine !== row.key
                    ? 0.4
                    : 1}
                onpointerenter={() => {
                    if (hoveredMachine !== undefined)
                        hoveredMachine = row.key;
                }}
                onpointerleave={() => {
                    if (hoveredMachine !== undefined)
                        hoveredMachine = "";
                }}
            >
                <div class="flex items-center gap-2">
                    <span class="min-w-0 flex-1 truncate">
                        {row.label}
                    </span>
                    <span class="shrink-0 tabular-nums">
                        {format(row.value)}
                    </span>
                </div>
                <div
                    class="h-0.5 rounded-full"
                    style:width={`${max > 0 ? Math.min((100 * row.value) / max, 100) : 0}%`}
                    style:background={row.color}
                ></div>
            </li>
        {/each}
    </ul>
{:else}
    <p class="text-sm text-muted-foreground">{empty}</p>
{/if}
