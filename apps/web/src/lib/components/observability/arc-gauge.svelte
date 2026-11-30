<script lang="ts">
    import MetricChart from "./metric-chart.svelte";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        percent,
        rangeChange,
        splitUnit,
        type ChartSeries,
    } from "$lib/observability";

    let {
        label,
        value,
        trend,
        span,
        color,
        start,
        end,
        max = 100,
        format = percent,
        loading = false,
    }: {
        label: string;
        /** 0 to `max`, a percent by default. */
        value: number | null;
        /** The same value over the range, drawn inside the arc. */
        trend: ChartSeries;
        /** How the range reads in the change line, e.g. "1 h". */
        span: string;
        color: string;
        start: number;
        end: number;
        /** Full scale of the arc. */
        max?: number;
        format?: (value: number) => string;
        loading?: boolean;
    } = $props();

    // A 270° arc open at the bottom
    const radius = 40;

    const arc = `M ${point(135).x} ${point(135).y} A ${radius} ${radius} 0 1 1 ${point(45).x} ${point(45).y}`;

    const filled = $derived(
        max > 0
            ? Math.min(Math.max((100 * (value ?? 0)) / max, 0), 100)
            : 0,
    );

    const parts = $derived(
        splitUnit(value === null ? "—" : format(value)),
    );

    const knob = $derived(point(135 + (270 * filled) / 100));

    const change = $derived(rangeChange(trend.points));

    function point(degrees: number) {
        const radians = (degrees * Math.PI) / 180;

        return {
            x: 50 + radius * Math.cos(radians),
            y: 50 + radius * Math.sin(radians),
        };
    }
</script>

{#if loading}
    <Skeleton loading label={`Loading ${label}`}>
        <div class="size-56 rounded-full">Loading {label}</div>
    </Skeleton>
{:else}
    <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value ?? undefined}
        aria-valuetext={value === null ? "No data" : format(value)}
        class="relative size-56"
    >
        <svg
            viewBox="0 0 100 100"
            class="size-full"
            aria-hidden="true"
        >
            <path
                d={arc}
                fill="none"
                stroke-width="3.5"
                stroke-linecap="round"
                class="stroke-foreground/12"
            />
            {#if value !== null}
                <path
                    d={arc}
                    fill="none"
                    stroke-width="3.5"
                    stroke-linecap="round"
                    pathLength="100"
                    stroke-dasharray={`${filled} 100`}
                    stroke={color}
                />
                <circle
                    cx={knob.x}
                    cy={knob.y}
                    r="3"
                    stroke-width="1.5"
                    stroke={color}
                    class="fill-background"
                />
            {/if}
            <text
                x={point(135).x}
                y="97"
                text-anchor="middle"
                class="fill-muted-foreground text-[5px]"
            >
                {format(0)}
            </text>
            <text
                x={point(45).x}
                y="97"
                text-anchor="middle"
                class="fill-muted-foreground text-[5px]"
            >
                {format(max)}
            </text>
        </svg>
        <div
            class="absolute inset-x-8 top-1/2 flex -translate-y-1/2 flex-col items-center"
        >
            <span
                class="flex items-baseline gap-0.5 text-4xl font-light tabular-nums"
            >
                {parts.number}
                <span class="text-sm text-muted-foreground">
                    {parts.unit}
                </span>
            </span>
            {#if change !== null}
                <span
                    class="text-xs text-muted-foreground tabular-nums"
                >
                    <span class="font-medium text-foreground">
                        {change >= 0 ? "+" : "−"}{format(
                            Math.abs(change),
                        )}
                    </span>
                    in {span}
                </span>
            {/if}
            <div class="mt-1 w-28">
                <MetricChart
                    compact
                    class="h-8 w-full"
                    series={[trend]}
                    {start}
                    {end}
                />
            </div>
        </div>
    </div>
{/if}
