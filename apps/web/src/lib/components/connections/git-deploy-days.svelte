<!-- How often each repository deployed this week: the more, the stronger its tile, and red if any failed. -->
<script lang="ts">
    import { heat } from "$lib/components/shared/heat";
    import HeatTile from "$lib/components/shared/heat-tile.svelte";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { deployDays } from "./git";

    let {
        repositoryUrls,
        deploys,
    }: {
        repositoryUrls: string[];
        deploys: Parameters<typeof deployDays>[1];
    } = $props();

    const { days, rows, total } = $derived(
        deployDays(repositoryUrls, deploys, new Date()),
    );

    const most = $derived(
        Math.max(
            ...rows.flatMap(({ cells }) =>
                cells.map(({ count }) => count),
            ),
        ),
    );

    const date = (day: Date) =>
        day.toLocaleDateString(undefined, {
            weekday: "short",
            month: "short",
            day: "numeric",
        });

    const plural = (count: number) =>
        `${count || "No"} ${count === 1 ? "deploy" : "deploys"}`;

    function fill({
        count,
        failed,
    }: {
        count: number;
        failed: number;
    }) {
        if (failed)
            return heat(count, most, {
                from: 34,
                to: 64,
                color: "destructive",
            });

        return heat(count, most, { from: 3 });
    }
</script>

<Frame class="min-w-0">
    <FrameHeader class="px-2.5 py-3">
        <FrameTitle class="flex items-center gap-2">
            Deploys in 7 days
            <Badge variant="secondary">{total}</Badge>
        </FrameTitle>
    </FrameHeader>
    <FramePanel class="p-2.5">
        <table
            class="w-full table-fixed border-separate border-spacing-0.5 text-center text-xs tabular-nums"
        >
            <thead>
                <tr>
                    <td class="w-22"></td>
                    {#each days as day (day.getTime())}
                        <th
                            scope="col"
                            title={date(day)}
                            class="h-6 font-normal text-muted-foreground"
                        >
                            {day
                                .toLocaleDateString(undefined, {
                                    weekday: "short",
                                })
                                .slice(0, 2)}
                        </th>
                    {/each}
                </tr>
            </thead>
            <tbody>
                {#each rows as { url, name, cells } (url)}
                    <tr>
                        <th
                            scope="row"
                            title={name}
                            class="truncate pe-1 text-start font-normal text-muted-foreground"
                        >
                            {name.split("/").at(-1)}
                        </th>
                        {#each cells as cell, index (index)}
                            {@const summary = `${plural(cell.count)}${cell.failed ? `, ${cell.failed} failed` : ""}`}
                            <HeatTile
                                label="{name}, {date(
                                    cell.day,
                                )}: {summary}"
                                fill={fill(cell)}
                                align={index > 1 ? "end" : "center"}
                            >
                                {cell.count || ""}
                                {#snippet details()}
                                    <span
                                        class="font-medium text-foreground"
                                    >
                                        {summary}
                                    </span>
                                    <br />
                                    {name}, {date(cell.day)}
                                {/snippet}
                            </HeatTile>
                        {/each}
                    </tr>
                {/each}
            </tbody>
        </table>
    </FramePanel>
</Frame>
