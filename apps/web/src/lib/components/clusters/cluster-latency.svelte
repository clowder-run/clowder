<!-- How long the machines take to reach each other: the slower the link, the stronger its tile. -->
<script lang="ts">
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { heat } from "$lib/components/shared/heat";
    import HeatTile from "$lib/components/shared/heat-tile.svelte";
    import { axisLabels } from "./latency";

    type Link = {
        from: string;
        to: string;
        medianMs: number;
        standardDevMs: number;
    };

    let {
        machines,
        links,
    }: { machines: { id: string; name: string }[]; links: Link[] } =
        $props();

    // Include endpoints missing from diagnostics so every measured path has a row and column.
    const nodes = $derived.by(() => {
        const names = new Map(
            machines.map(({ id, name }) => [id, name]),
        );

        for (const id of links.flatMap(({ from, to }) => [from, to]))
            if (!names.has(id)) names.set(id, id);

        const labels = axisLabels([...names.values()]);

        return [...names].map(([id, name], index) => ({
            id,
            name,
            label: labels[index] ?? name,
        }));
    });

    // A path measured more than once shows its slowest median, so a slow sample is never hidden.
    const paths = $derived.by(() => {
        const slowest = new Map<string, Link>();

        for (const link of links) {
            const path = `${link.from} ${link.to}`;
            const seen = slowest.get(path);

            if (!seen || link.medianMs > seen.medianMs)
                slowest.set(path, link);
        }

        return slowest;
    });

    // At least 100 ms, which keeps a cluster in one region faint.
    const ceiling = $derived(
        Math.max(100, ...links.map(({ medianMs }) => medianMs)),
    );

    const longest = $derived(
        Math.max(...nodes.map(({ label }) => label.length)),
    );

    // About 45 characters fit side by side in the rail, the rows' names included; more stand upright.
    const upright = $derived((nodes.length + 1) * longest > 45);

    function round(ms: number) {
        if (ms < 0.1) return "<0.1";

        return ms.toFixed(ms < 10 ? 1 : 0);
    }
</script>

<Frame class="min-w-0">
    <FrameHeader class="px-2.5 py-3">
        <FrameTitle>Latency in ms</FrameTitle>
    </FrameHeader>
    <FramePanel class="p-2.5">
        <table
            class={[
                "w-full table-fixed border-separate border-spacing-0.5 text-center tabular-nums",
                nodes.length > 8 ? "text-[9px]" : "text-xs",
            ]}
        >
            <thead>
                <tr>
                    <td
                        class="text-xs"
                        style:width="{Math.min(longest, 12)}ch"
                    ></td>
                    {#each nodes as { id, name, label } (id)}
                        <th
                            scope="col"
                            title={name}
                            class="h-6 align-bottom text-xs font-normal text-muted-foreground"
                        >
                            <span
                                class={upright
                                    ? "inline-block max-h-20 rotate-180 truncate leading-none [writing-mode:vertical-rl]"
                                    : "block truncate leading-6"}
                            >
                                {label}
                            </span>
                        </th>
                    {/each}
                </tr>
            </thead>
            <tbody>
                {#each nodes as from (from.id)}
                    <tr>
                        <th
                            scope="row"
                            title={from.name}
                            class="truncate text-start text-xs font-normal text-muted-foreground"
                        >
                            {from.label}
                        </th>
                        {#each nodes as to, column (to.id)}
                            {@const link = paths.get(
                                `${from.id} ${to.id}`,
                            )}
                            {#if link}
                                {@const exact =
                                    link.medianMs.toFixed(1)}
                                {@const jitter =
                                    link.standardDevMs.toFixed(1)}
                                <HeatTile
                                    label="{from.name} to {to.name}, {exact} ms, plus or minus {jitter}"
                                    fill={heat(
                                        link.medianMs,
                                        ceiling,
                                    )}
                                    align={column ? "end" : "start"}
                                >
                                    <!-- In a big cluster a tile gets narrower than its number. -->
                                    <span class="@container block">
                                        <span
                                            class="hidden @min-[15px]:inline"
                                        >
                                            {round(link.medianMs)}
                                        </span>
                                    </span>
                                    {#snippet details()}
                                        <span
                                            class="font-medium text-foreground"
                                        >
                                            {exact} ms
                                        </span>
                                        ± {jitter}
                                        <br />
                                        {from.name} to {to.name}
                                    {/snippet}
                                </HeatTile>
                            {:else if from.id === to.id}
                                <td></td>
                            {:else}
                                <td class="text-muted-foreground">
                                    <span aria-hidden="true">–</span>
                                    <span class="sr-only">
                                        Not measured
                                    </span>
                                </td>
                            {/if}
                        {/each}
                    </tr>
                {/each}
            </tbody>
        </table>
    </FramePanel>
</Frame>
