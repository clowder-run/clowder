<script lang="ts">
    import MetricChart from "./metric-chart.svelte";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import {
        Tabs,
        TabsList,
        TabsPanel,
        TabsTab,
    } from "$lib/components/ui/tabs";
    import {
        bytes,
        count,
        duration,
        partPoints,
        percent,
        ratioPoints,
        sumPoints,
        type ChartSeries,
        type MetricUnit,
    } from "$lib/observability";
    import { parseAsStringLiteral, useQueryState } from "nuqs-svelte";

    let {
        bandwidth,
        status,
        percentiles,
        start,
        end,
        loading,
        totals,
    }: {
        /** Bytes served per second, one series per service. */
        bandwidth: ChartSeries[];
        /** Responses per second, one series per status class, keyed by it ("2xx"). */
        status: ChartSeries[];
        /** Latency over every selected service, keyed "p50", "p95" and "p99". */
        percentiles: ChartSeries[];
        start: number;
        end: number;
        loading: boolean;
        /** Over the whole range; null while they load. */
        totals: {
            requests: number | null;
            errors: number | null;
            bytes: number | null;
            latency: number | null;
        };
    } = $props();

    const metrics = [
        "requests",
        "errors",
        "latency",
        "bandwidth",
    ] as const;

    type Metric = (typeof metrics)[number];

    const metric = useQueryState(
        "metric",
        parseAsStringLiteral(metrics)
            .withDefault("requests")
            .withOptions({ shallow: true, scroll: false }),
    );

    const errorRate = $derived(
        totals.requests && totals.errors !== null
            ? (100 * totals.errors) / totals.requests
            : null,
    );

    const tiles: { id: Metric; title: string; value: string }[] =
        $derived([
            {
                id: "requests",
                title: "Requests",
                value: count(totals.requests),
            },
            {
                id: "errors",
                title: "Server errors",
                value: percent(errorRate),
            },
            {
                id: "latency",
                title: "P95 latency",
                value: duration(totals.latency),
            },
            {
                id: "bandwidth",
                title: "Data served",
                value: bytes(totals.bytes),
            },
        ]);

    const errorRates = $derived.by(() => {
        const responses = sumPoints(
            status.map((item) => item.points),
        );

        return [
            ["5xx", "var(--destructive)"],
            ["4xx", "var(--warning)"],
        ].map(([key, color]) => ({
            key,
            label: key,
            color,
            points: ratioPoints(
                partPoints(
                    status.find((item) => item.key === key)?.points,
                    responses,
                ),
                responses,
                100,
            ),
        }));
    });

    // Without errors there is no peak to scale to, and a rounding error shouldn't fill the chart.
    const quiet = $derived(
        errorRates.every((item) =>
            item.points.every((point) => (point.value ?? 0) < 1),
        ),
    );

    const chart: {
        series: ChartSeries[];
        unit: MetricUnit;
        style?: "bars" | "fill";
        max?: number;
    } = $derived.by(() => {
        switch (metric.current) {
            case "requests":
                return {
                    series: status,
                    unit: "requests",
                    style: "bars",
                };
            case "errors":
                return {
                    series: errorRates,
                    unit: "percent",
                    max: quiet ? 1 : undefined,
                };
            case "latency":
                return { series: percentiles, unit: "duration" };
            case "bandwidth":
                return {
                    series: [
                        {
                            key: "bandwidth",
                            label: "Data served",
                            color: "var(--info)",
                            points: sumPoints(
                                bandwidth.map((item) => item.points),
                            ),
                        },
                    ],
                    unit: "rate",
                    style: "fill",
                };
        }
    });
</script>

<Frame class="min-w-0">
    <Tabs
        class="gap-1"
        value={metric.current}
        onValueChange={(value) => {
            const next = metrics.find((item) => item === value);

            if (next) metric.current = next;
        }}
    >
        <TabsList
            class="grid w-full grid-cols-2 gap-1 bg-transparent p-0 lg:grid-cols-4 *:data-[slot=tab-indicator]:rounded-xl"
        >
            {#each tiles as tile (tile.id)}
                <TabsTab
                    value={tile.id}
                    class="h-auto min-w-0 flex-col items-start gap-1 rounded-xl px-4 py-3 sm:h-auto"
                >
                    <span
                        class="text-xs font-normal text-muted-foreground"
                    >
                        {tile.title}
                    </span>
                    <span
                        class="max-w-full truncate text-2xl font-light text-foreground tabular-nums"
                    >
                        {tile.value}
                    </span>
                </TabsTab>
            {/each}
        </TabsList>
        <TabsPanel value={metric.current}>
            <FramePanel class="min-w-0 p-4">
                <MetricChart
                    series={chart.series}
                    unit={chart.unit}
                    max={chart.max}
                    bars={chart.style === "bars"}
                    fill={chart.style === "fill"}
                    legend
                    pickLines={false}
                    {start}
                    {end}
                    {loading}
                />
            </FramePanel>
        </TabsPanel>
    </Tabs>
</Frame>
