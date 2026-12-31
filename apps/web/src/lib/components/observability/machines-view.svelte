<script lang="ts">
    import ServicesTable from "./services-table.svelte";
    import MetricChart from "./metric-chart.svelte";
    import { metricChartSync } from "./chart-sync";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { Tabs, TabsList, TabsTab } from "$lib/components/ui/tabs";
    import {
        bytes,
        chartSeries,
        chartSeriesRatio,
        cpuModeSeries,
        filesystemRows,
        machineValue,
        percent,
        serviceRows,
        valueAt,
        type ClusterData,
        type MachineData,
    } from "$lib/observability";
    import { usageDisplay } from "$lib/observability/usage-display.svelte";
    import { revealInScroller } from "$lib/reveal-in-scroller";
    import type { MachineMetricName } from "@clowder/api/observability";
    import { parseAsBoolean, useQueryState } from "nuqs-svelte";

    let {
        machines,
        start,
        end,
        filesystemsLoading,
        metricPending,
        containerData,
        containersLoading,
        machine = $bindable(""),
        search = $bindable(""),
    }: {
        machines: MachineData[];
        start: number;
        end: number;
        filesystemsLoading: boolean;
        metricPending: (names: MachineMetricName[]) => boolean;
        /** Clusters with their services and latest container metrics. */
        containerData: ClusterData[];
        containersLoading: boolean;
        machine?: string;
        search?: string;
    } = $props();

    const selected = $derived(
        machines.find((item) => item.key === machine) ?? machines[0],
    );

    const shown = $derived(selected ? [selected] : []);

    // Machine names only repeat across clusters, so the cluster is only worth showing then.
    const manyClusters = $derived(
        new Set(machines.map((item) => item.cluster.id)).size > 1,
    );

    const showPercent = $derived(usageDisplay.current === "percent");

    const cpuModes = $derived(cpuModeSeries(shown, showPercent));

    const memory = $derived(
        (showPercent
            ? chartSeriesRatio(shown, "memory", "memoryTotal")
            : chartSeries(shown, "memory")
        ).map((item) => ({
            ...item,
            label: "Used",
            color: "var(--chart-3)",
        })),
    );

    const grouped = useQueryState(
        "grouped",
        parseAsBoolean
            .withDefault(false)
            .withOptions({ shallow: true, scroll: false }),
    );

    const services = $derived(
        selected ? serviceRows(containerData, selected.key) : [],
    );

    const filesystems = $derived(filesystemRows(shown));

    // Filesystem cards follow the shared cursor like every other number on the page.
    const sync = metricChartSync();

    const hovered = $derived(sync?.time ?? null);

    function capacity(name: "cores" | "memoryTotal") {
        return selected
            ? (machineValue(selected, name) ?? undefined)
            : undefined;
    }

    /** Two directions of one machine's traffic, e.g. disk reads and writes. */
    function directions(
        first: [MachineMetricName, string],
        second: [MachineMetricName, string],
    ) {
        return [first, second].flatMap(([name, label], index) =>
            chartSeries(shown, name).map((item) => ({
                ...item,
                label,
                color: `var(--chart-${index === 0 ? 1 : 5})`,
                dashed: false,
            })),
        );
    }
</script>

{#if selected}
    <Tabs
        value={selected.key}
        onValueChange={(value) => (machine = String(value))}
    >
        <TabsList
            variant="underline"
            class="no-scrollbar max-w-full justify-start overflow-x-auto overflow-y-hidden"
        >
            {#each machines as item (item.key)}
                <TabsTab
                    value={item.key}
                    {@attach item.key === selected.key &&
                        revealInScroller}
                >
                    <span
                        class="size-2 rounded-full"
                        style:background={item.color}
                    ></span>
                    {manyClusters
                        ? `${item.cluster.name} / ${item.name}`
                        : item.name}
                </TabsTab>
            {/each}
        </TabsList>
    </Tabs>

    <Frame>
        <FrameHeader>
            <FrameTitle>CPU by mode</FrameTitle>
        </FrameHeader>
        <FramePanel class="min-w-0 p-4">
            <MetricChart
                series={cpuModes}
                stacked
                legend
                loading={metricPending(["cpuMode", "cores"])}
                {start}
                {end}
                unit={showPercent ? "percent" : "cores"}
                max={showPercent ? 100 : capacity("cores")}
                pickLines={false}
            />
        </FramePanel>
    </Frame>

    <div class="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Frame class="min-w-0">
            <FrameHeader>
                <FrameTitle>Memory</FrameTitle>
            </FrameHeader>
            <FramePanel class="min-w-0 p-4">
                <MetricChart
                    series={memory}
                    fill
                    legend
                    loading={metricPending(["memory", "memoryTotal"])}
                    {start}
                    {end}
                    unit={showPercent ? "percent" : "bytes"}
                    max={showPercent ? 100 : capacity("memoryTotal")}
                    pickLines={false}
                />
            </FramePanel>
        </Frame>
        <Frame class="min-w-0">
            <FrameHeader>
                <FrameTitle>Disk I/O</FrameTitle>
            </FrameHeader>
            <FramePanel class="min-w-0 p-4">
                <MetricChart
                    series={directions(
                        ["diskRead", "Read"],
                        ["diskWrite", "Write"],
                    )}
                    fill
                    legend
                    loading={metricPending(["diskRead", "diskWrite"])}
                    {start}
                    {end}
                    unit="rate"
                    pickLines={false}
                />
            </FramePanel>
        </Frame>
        <Frame class="min-w-0 lg:col-span-2 xl:col-span-1">
            <FrameHeader>
                <FrameTitle>Network</FrameTitle>
            </FrameHeader>
            <FramePanel class="min-w-0 p-4">
                <MetricChart
                    series={directions(
                        ["networkIn", "Received"],
                        ["networkOut", "Sent"],
                    )}
                    fill
                    legend
                    loading={metricPending([
                        "networkIn",
                        "networkOut",
                    ])}
                    {start}
                    {end}
                    unit="rate"
                    pickLines={false}
                />
            </FramePanel>
        </Frame>
    </div>

    {#if filesystems.length}
        <Frame>
            <div class="grid gap-1 sm:grid-cols-2 xl:grid-cols-3">
                {#each filesystems as row (row.key)}
                    <FramePanel
                        class="flex min-w-0 flex-col overflow-hidden p-0"
                    >
                        <div
                            class="flex items-start justify-between gap-3 p-4 pb-2"
                        >
                            <div class="min-w-0">
                                <p class="truncate text-sm">
                                    {row.mountpoint}
                                </p>
                                <p
                                    class="truncate font-mono text-xs text-muted-foreground"
                                >
                                    {row.device} · {row.fstype}
                                </p>
                            </div>
                            <div class="shrink-0 text-right">
                                <p
                                    class="text-2xl font-light tabular-nums"
                                >
                                    {percent(
                                        hovered === null
                                            ? row.percent
                                            : valueAt(
                                                  row.points,
                                                  hovered,
                                              ),
                                    )}
                                </p>
                                <p
                                    class="text-xs text-muted-foreground tabular-nums"
                                >
                                    {bytes(row.used)} / {bytes(
                                        row.total,
                                    )}
                                </p>
                            </div>
                        </div>
                        <MetricChart
                            compact
                            fill
                            class="h-16 w-full"
                            series={[
                                {
                                    key: row.key,
                                    label: row.mountpoint,
                                    color: "var(--chart-1)",
                                    points: row.points,
                                },
                            ]}
                            {start}
                            {end}
                            max={100}
                            loading={filesystemsLoading}
                        />
                    </FramePanel>
                {/each}
            </div>
        </Frame>
    {/if}

    <ServicesTable
        data={services}
        bind:grouped={
            () => grouped.current,
            (value) => (grouped.current = value)
        }
        loading={containersLoading}
        bind:search
    />
{/if}
