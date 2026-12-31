<script lang="ts">
    import { count, percent } from "$lib/observability";

    const shownRows = 7;

    let {
        label,
        rows: allRows,
    }: {
        /** Accessible name of the list. */
        label: string;
        /** Sorted by requests, descending. Rows past the first few fold into one. */
        rows: { key: string; label: string; requests: number }[];
    } = $props();

    const rows = $derived.by(() => {
        if (allRows.length <= shownRows) return allRows;

        const rest = allRows.slice(shownRows - 1);

        return [
            ...allRows.slice(0, shownRows - 1),
            {
                // Never a real label value, unlike "other", which Alloy uses for clients.
                key: "more",
                label: `${rest.length} more`,
                requests: rest.reduce(
                    (sum, row) => sum + row.requests,
                    0,
                ),
            },
        ];
    });

    const total = $derived(
        rows.reduce((sum, row) => sum + row.requests, 0),
    );

    function share(requests: number) {
        return total ? (100 * requests) / total : 0;
    }
</script>

<ul class="space-y-1" aria-label={label}>
    {#each rows as row (row.key)}
        <li
            class="relative flex items-center gap-3 px-2.5 py-1.5 text-sm"
        >
            <span
                class="absolute inset-y-0 left-0 rounded-md bg-foreground/6"
                style:width={`${share(row.requests)}%`}
                aria-hidden="true"
            ></span>
            <span class="relative min-w-0 flex-1 truncate">
                {row.label}
            </span>
            <span class="relative shrink-0 tabular-nums">
                {count(row.requests)}
            </span>
            <span
                class="relative w-12 shrink-0 text-right text-xs text-muted-foreground tabular-nums"
            >
                {percent(share(row.requests))}
            </span>
        </li>
    {/each}
</ul>
