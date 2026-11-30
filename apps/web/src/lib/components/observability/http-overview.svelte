<script lang="ts">
    import ArcGauge from "./arc-gauge.svelte";
    import Gauge from "./gauge.svelte";
    import MetricChart from "./metric-chart.svelte";
    import TopList from "./top-list.svelte";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import {
        bandwidth as byteRate,
        bytes,
        count,
        current,
        duration,
        partPoints,
        percent,
        perSecond,
        requests as requestRate,
        spanText,
        splitUnit,
        successPoints,
        sumPoints,
        valueAt,
        type ChartSeries,
        type MetricUnit,
    } from "$lib/observability";
    import { metricChartSync } from "./chart-sync";
    import type { MetricPoint } from "@clowder/api/observability";

    let {
        requests,
        latency,
        bandwidth,
        status,
        percentiles,
        start,
        end,
        step,
        loading,
        totals,
        hovered = $bindable(""),
    }: {
        /** Requests per second, one series per service. */
        requests: ChartSeries[];
        /** P95 latency, one series per service. */
        latency: ChartSeries[];
        /** Bytes served per second, one series per service. */
        bandwidth: ChartSeries[];
        /** Responses per second, one series per status class, keyed by it ("2xx"). */
        status: ChartSeries[];
        /** Latency over every selected service, keyed "p50", "p95" and "p99". */
        percentiles: ChartSeries[];
        start: number;
        end: number;
        /** The largest step of the charted windows; an older newest sample is stale. */
        step: number;
        loading: boolean;
        /** Range totals from the summary; null while it loads. */
        totals: {
            requests: number | null;
            errors: number | null;
            bytes: number | null;
        };
        hovered?: string;
    } = $props();

    const span = $derived(spanText(end - start));

    const sync = metricChartSync();

    const time = $derived(sync?.time ?? null);

    /** The value at the hovered time, or the current sample when nothing is hovered. */
    function shown(points: MetricPoint[]) {
        return time === null
            ? current(points, end, step)
            : valueAt(points, time);
    }

    /** Rates have no natural maximum, so their dials read against the highest value in the range. */
    function peak(points: MetricPoint[]) {
        return points.reduce(
            (top, point) => Math.max(top, point.value ?? 0),
            0,
        );
    }

    function total(series: ChartSeries[]) {
        return sumPoints(series.map((item) => item.points));
    }

    function points(series: ChartSeries[], key: string) {
        return series.find((item) => item.key === key)?.points;
    }

    const responses = $derived(total(status));

    const serverErrors = $derived(
        partPoints(points(status, "5xx"), responses),
    );

    const clientErrors = $derived(
        partPoints(points(status, "4xx"), responses),
    );

    const success = $derived({
        key: "success",
        label: "Success rate",
        color: "var(--success)",
        points: successPoints(points(status, "5xx"), responses),
    });

    const p95 = $derived({
        key: "p95",
        label: "P95 latency",
        color: "var(--chart-3)",
        points: points(percentiles, "p95") ?? [],
    });

    function top(series: ChartSeries[]) {
        return series
            .flatMap((item) => {
                const value = shown(item.points);

                return value === null
                    ? []
                    : [
                          {
                              key: item.machineKey ?? item.key,
                              label: item.label,
                              value,
                              color: item.color,
                          },
                      ];
            })
            .toSorted((a, b) => b.value - a.value)
            .slice(0, 6);
    }

    const topRequests = $derived(top(requests));

    const topLatency = $derived(top(latency));

    function errorShare() {
        const rate = shown(success.points);

        return percent(rate === null ? null : 100 - rate);
    }
</script>

{#snippet header(title: string)}
    <span class="block truncate text-sm text-muted-foreground">
        {title}
    </span>
{/snippet}

{#snippet rate(
    title: string,
    series: MetricPoint[],
    format: (value: number | null) => string,
    color: string,
    detail: string,
)}
    {@const value = shown(series)}
    <FramePanel class="flex min-w-0 flex-col p-4">
        {@render header(title)}
        <div class="flex flex-1 items-center justify-center py-3">
            <Gauge
                label={title}
                {value}
                max={peak(series)}
                text={format(value)}
                {color}
                {loading}
            />
        </div>
        <p
            class="text-center text-xs text-muted-foreground tabular-nums"
        >
            {detail}
        </p>
    </FramePanel>
{/snippet}

{#snippet arc(
    title: string,
    trend: ChartSeries,
    max: number | undefined,
    format: ((value: number) => string) | undefined,
)}
    <FramePanel class="flex min-w-0 flex-col p-4">
        {@render header(title)}
        <div class="flex flex-1 items-center justify-center">
            <ArcGauge
                label={title}
                value={shown(trend.points)}
                {trend}
                {span}
                color={trend.color}
                {start}
                {end}
                {max}
                {format}
                {loading}
            />
        </div>
    </FramePanel>
{/snippet}

{#snippet ranking(
    title: string,
    rows: ReturnType<typeof top>,
    format: (value: number) => string,
)}
    <FramePanel class="min-w-0 p-4">
        {@render header(title)}
        <div class="mt-4">
            <TopList
                {rows}
                max={rows[0]?.value}
                {format}
                empty="No services with traffic"
                bind:hoveredMachine={hovered}
            />
        </div>
    </FramePanel>
{/snippet}

{#snippet stall(
    title: string,
    text: string,
    detail: string,
    series: ChartSeries[],
    unit: MetricUnit,
    style: "stacked" | "fill" | "lines",
)}
    {@const parts = splitUnit(text)}
    <FramePanel class="flex min-w-0 flex-col overflow-hidden p-0">
        <div class="p-4 pb-2">
            {@render header(title)}
            <p class="mt-1 truncate text-4xl font-light tabular-nums">
                {parts.number}
                <span class="text-sm text-muted-foreground">
                    {parts.unit}
                </span>
            </p>
            <p
                class="truncate text-xs text-muted-foreground tabular-nums"
            >
                {detail}
            </p>
        </div>
        <MetricChart
            compact
            fill={style === "fill"}
            stacked={style === "stacked"}
            class="min-h-28 w-[102.5%] flex-1 -m-1"
            {series}
            {unit}
            {start}
            {end}
            {loading}
            hoveredMachine={hovered}
        />
    </FramePanel>
{/snippet}

<Frame>
    <div
        class="grid gap-1 sm:grid-cols-2 xl:grid-cols-[1fr_2fr_2fr_1fr]"
    >
        {@render rate(
            "Requests",
            total(requests),
            requestRate,
            "var(--chart-1)",
            `${count(totals.requests)} in ${span}`,
        )}
        {@render arc("Success rate", success, undefined, undefined)}
        {@render arc("P95 latency", p95, peak(p95.points), duration)}
        {@render rate(
            "Data served",
            total(bandwidth),
            byteRate,
            "var(--chart-5)",
            `${bytes(totals.bytes)} in ${span}`,
        )}
        {@render rate(
            "Server errors",
            serverErrors,
            perSecond,
            "var(--destructive)",
            `${count(totals.errors)} in ${span}`,
        )}
        {@render ranking(
            "Top services by requests",
            topRequests,
            requestRate,
        )}
        {@render ranking("Top services by P95", topLatency, duration)}
        {@render rate(
            "Client errors",
            clientErrors,
            perSecond,
            "var(--warning)",
            "4xx responses",
        )}
    </div>
    <div class="mt-1 grid gap-1 sm:grid-cols-2 xl:grid-cols-4">
        {@render stall(
            "Requests by service",
            requestRate(shown(total(requests))),
            `${requests.length} services`,
            requests,
            "requests",
            "stacked",
        )}
        {@render stall(
            "Server errors",
            perSecond(shown(serverErrors)),
            `${errorShare()} of responses`,
            [
                {
                    key: "5xx",
                    label: "5xx",
                    color: "var(--destructive)",
                    points: serverErrors,
                },
            ],
            "perSecond",
            "fill",
        )}
        {@render stall(
            "Latency",
            duration(shown(p95.points)),
            `p50 ${duration(shown(points(percentiles, "p50") ?? []))} · p99 ${duration(shown(points(percentiles, "p99") ?? []))}`,
            percentiles,
            "duration",
            "lines",
        )}
        {@render stall(
            "Responses by status",
            perSecond(shown(responses)),
            status
                .map(
                    (item) =>
                        `${item.label} ${perSecond(shown(item.points))}`,
                )
                .join(" · "),
            status,
            "perSecond",
            "stacked",
        )}
    </div>
</Frame>
