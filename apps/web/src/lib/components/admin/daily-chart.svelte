<script lang="ts" module>
    /** "2026-12-24" as "Dec 24". Days are in UTC, so they're shown in it too. */
    function dayLabel(day: string) {
        return new Date(day).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
            timeZone: "UTC",
        });
    }
</script>

<script lang="ts">
    import CanvasChart from "$lib/components/observability/canvas-chart.svelte";
    import { count } from "$lib/observability";
    import {
        barY,
        defineChart,
        ruleY,
        stack,
    } from "@tanstack/charts";
    import { scaleBand } from "@tanstack/charts/scales/band";
    import { scaleLinear } from "@tanstack/charts/scales/linear";
    import { tooltip } from "@tanstack/charts/tooltip";
    import { portal } from "@tanstack/charts/tooltip/portal";

    let {
        label,
        days,
        series,
    }: {
        /** Accessible name of the chart. */
        label: string;
        days: string[];
        /** Stacked from the bottom, each with one value per day. */
        series: { label: string; color: string; values: number[] }[];
    } = $props();

    const bars = $derived(
        series.flatMap((item) =>
            days.map((day, index) => ({
                day,
                series: item.label,
                color: item.color,
                value: item.values[index] ?? 0,
            })),
        ),
    );

    const yScale = $derived.by(() => {
        const totals = days.map((_, index) =>
            series.reduce(
                (sum, item) => sum + (item.values[index] ?? 0),
                0,
            ),
        );

        return scaleLinear()
            .domain([0, Math.max(1, ...totals)])
            .nice(3);
    });

    const definition = $derived(
        defineChart({
            marks: [
                ruleY([0], { strokeOpacity: 0.15 }),
                barY(bars, {
                    x: "day",
                    y: "value",
                    z: "series",
                    key: (bar) => `${bar.series} ${bar.day}`,
                    fill: (bar) => bar.color,
                    layout: stack({
                        order: series.map((item) => item.label),
                    }),
                    maxThickness: 32,
                    radius: { end: 3 },
                }),
            ],
            scales: {
                x: {
                    scale: scaleBand<string>()
                        .domain(days)
                        .padding(0.25),
                    axis: {
                        line: false,
                        ticks: {
                            values: days.filter(
                                (_, index) =>
                                    index %
                                        Math.ceil(days.length / 7) ===
                                    0,
                            ),
                            size: 0,
                            format: dayLabel,
                        },
                    },
                },
                y: {
                    scale: yScale,
                    grid: true,
                    axis: {
                        line: false,
                        ticks: {
                            // Nothing happens half a time.
                            values: yScale
                                .ticks(3)
                                .filter(Number.isInteger),
                            size: 0,
                            format: count,
                        },
                    },
                },
            },
            pointer: true,
            keyboard: true,
            focus: "group-x",
            maxFocusDistance: Number.POSITIVE_INFINITY,
            tooltip: {
                use: tooltip,
                portal,
                sticky: false,
                anchor: "pointer",
                placement: ["right", "left", "bottom", "top"],
                offset: 12,
                content: (points) => {
                    const day = String(points[0]?.xValue ?? "");
                    const index = days.indexOf(day);

                    return {
                        title: dayLabel(day),
                        // The last series is on top of the stack, so it comes first.
                        rows: series.toReversed().map((item) => ({
                            label: item.label,
                            value: count(item.values[index]),
                            color: item.color,
                        })),
                    };
                },
            },
        }),
    );
</script>

<div
    class="h-40 w-full min-w-0 text-xs text-muted-foreground select-none sm:h-48 [--ts-chart-tooltip-background:var(--popover)] [--ts-chart-tooltip-border-radius:var(--radius)] [--ts-chart-tooltip-border:1px_solid_var(--border)] [--ts-chart-tooltip-color:var(--popover-foreground)]"
>
    <CanvasChart {definition} ariaLabel={label} class="size-full" />
</div>
