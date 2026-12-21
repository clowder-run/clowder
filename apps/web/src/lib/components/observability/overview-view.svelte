<script lang="ts">
    import ArcGauge from "./arc-gauge.svelte";
    import Gauge from "./gauge.svelte";
    import MetricChart from "./metric-chart.svelte";
    import TopList from "./top-list.svelte";
    import { Badge } from "$lib/components/ui/badge";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import {
        averagePoints,
        bandwidth,
        current,
        machinesUsage,
        machineValue,
        metric,
        metricEnd,
        ratioPoints,
        spanText,
        sumMachines,
        totalPoints,
        usageLevel,
        valueAt,
        type MachineData,
    } from "$lib/observability";
    import { metricChartSync } from "./chart-sync";
    import type {
        MachineMetricName,
        MetricName,
    } from "@clowder/api/observability";

    let {
        visibleMachines,
        start,
        end,
        metricPending,
    }: {
        visibleMachines: MachineData[];
        start: number;
        end: number;
        metricPending: (names: MachineMetricName[]) => boolean;
    } = $props();

    let hoveredMachine = $state("");

    const usage = $derived(machinesUsage(visibleMachines));

    const step = $derived(
        Math.max(
            ...visibleMachines.map((machine) => machine.cluster.step),
            0,
        ),
    );

    const span = $derived(spanText(end - start));

    const colors = {
        cpu: "var(--chart-1)",
        memory: "var(--chart-3)",
        in: "var(--chart-1)",
        out: "var(--chart-5)",
    };

    const cpuTrend = $derived({
        key: "cpu",
        label: "CPU",
        color: colors.cpu,
        // cpu samples are 100 × cores busy, so over cores they are already a percent.
        points: ratioPoints(
            totalPoints(visibleMachines, "cpu"),
            totalPoints(visibleMachines, "cores"),
            1,
        ),
    });

    const memoryTrend = $derived({
        key: "memory",
        label: "Memory",
        color: colors.memory,
        points: ratioPoints(
            totalPoints(visibleMachines, "memory"),
            totalPoints(visibleMachines, "memoryTotal"),
            100,
        ),
    });

    /** Rates have no natural maximum, so their dials read against the highest total in the range. */
    function peak(name: MachineMetricName) {
        return totalPoints(visibleMachines, name).reduce(
            (top, point) => Math.max(top, point.value ?? 0),
            0,
        );
    }

    function levels(kind: "cpu" | "memory") {
        const each = visibleMachines.map((item) =>
            usageLevel(kind, machinesUsage([item])[kind].percent),
        );

        return {
            critical: each.filter((level) => level === "critical")
                .length,
            warning: each.filter((level) => level === "warning")
                .length,
        };
    }

    const sync = metricChartSync();

    const time = $derived(sync?.time ?? null);

    /** A series' value at the hovered time, or `latest` when nothing is hovered. */
    function shown(
        points: { time: number; value: number | null }[],
        latest: number | null,
    ) {
        return time === null ? latest : valueAt(points, time);
    }

    function machinePercent(
        item: MachineData,
        kind: "cpu" | "memory",
    ) {
        const [used, capacity, scale] =
            kind === "cpu"
                ? (["cpu", "cores", 1] as const)
                : (["memory", "memoryTotal", 100] as const);

        return shown(
            ratioPoints(
                metric(item.cluster, used, item.id),
                metric(item.cluster, capacity, item.id),
                scale,
            ),
            machinesUsage([item])[kind].percent,
        );
    }

    function topMachines(kind: "cpu" | "memory") {
        return visibleMachines
            .flatMap((item) => {
                const value = machinePercent(item, kind);

                return value === null
                    ? []
                    : [
                          {
                              key: item.key,
                              label: `${item.cluster.name} / ${item.name}`,
                              value,
                              color: item.color,
                          },
                      ];
            })
            .toSorted((a, b) => b.value - a.value)
            .slice(0, 6);
    }

    const overloaded = $derived(
        visibleMachines.filter(
            (item) =>
                (machineValue(item, "load") ?? 0) >
                (machineValue(item, "cores") ?? Infinity),
        ).length,
    );
</script>

{#snippet header(
    title: string,
    count?: { critical: number; warning: number },
)}
    <div class="flex min-h-5 items-center justify-between gap-2">
        <span class="truncate text-sm text-muted-foreground">
            {title}
        </span>
        {#if count}
            {#if count.critical}
                <Badge variant="error">
                    {count.critical} critical
                </Badge>
            {:else if count.warning}
                <Badge variant="warning">
                    {count.warning} warning
                </Badge>
            {:else}
                <span
                    class="size-2 rounded-full bg-success"
                    role="img"
                    aria-label="All machines normal"
                ></span>
            {/if}
        {/if}
    </div>
{/snippet}

{#snippet rate(title: string, name: MetricName, color: string)}
    {@const value = shown(
        totalPoints(visibleMachines, name),
        sumMachines(visibleMachines, name),
    )}
    <FramePanel class="flex min-w-0 flex-col p-4">
        {@render header(title)}
        <div class="flex flex-1 items-center justify-center py-3">
            <Gauge
                label={title}
                {value}
                max={peak(name)}
                text={bandwidth(value)}
                {color}
                loading={metricPending([name])}
            />
        </div>
    </FramePanel>
{/snippet}

{#snippet usageArc(
    title: string,
    kind: "cpu" | "memory",
    trend: typeof cpuTrend,
    names: MachineMetricName[],
)}
    <!-- CPU and memory lead once the grid is too narrow to keep them in the middle. -->
    <FramePanel class="flex min-w-0 flex-col p-4 max-xl:order-first">
        {@render header(title, levels(kind))}
        <div class="flex flex-1 items-center justify-center">
            <ArcGauge
                label={title}
                value={shown(trend.points, usage[kind].percent)}
                {trend}
                {span}
                color={trend.color}
                {start}
                {end}
                loading={metricPending(names)}
            />
        </div>
    </FramePanel>
{/snippet}

{#snippet stall(
    title: string,
    name: MachineMetricName,
    unit: string,
    count?: { critical: number; warning: number },
)}
    {@const points = averagePoints(visibleMachines, name)}
    {@const latestEnd = Math.max(
        ...visibleMachines.map((machine) =>
            metricEnd(machine.cluster, name),
        ),
        0,
    )}
    {@const value = shown(points, current(points, latestEnd, step))}
    <FramePanel class="flex min-w-0 flex-col overflow-hidden p-0">
        <div class="p-4 pb-2">
            {@render header(title, count)}
            <p class="mt-1 text-4xl font-light tabular-nums">
                {value === null ? "—" : value.toFixed(2)}
                <span class="text-sm text-muted-foreground">
                    {unit}
                </span>
            </p>
        </div>
        <MetricChart
            compact
            fill
            class="min-h-28 w-[102.5%] flex-1 -m-1"
            series={[
                { key: name, label: title, color: colors.in, points },
            ]}
            {start}
            {end}
            loading={metricPending([name])}
        />
    </FramePanel>
{/snippet}

{#snippet top(title: string, kind: "cpu" | "memory")}
    <FramePanel class="min-w-0 p-4">
        {@render header(title)}
        <div class="mt-4">
            <TopList rows={topMachines(kind)} bind:hoveredMachine />
        </div>
    </FramePanel>
{/snippet}

<Frame class="xl:min-h-0 xl:flex-1">
    <div
        class="grid gap-1 sm:grid-cols-2 xl:flex-[2] xl:grid-cols-[1fr_2fr_2fr_1fr]"
    >
        {@render rate("Disk reads", "diskRead", colors.in)}
        {@render usageArc("CPU", "cpu", cpuTrend, ["cpu", "cores"])}
        {@render usageArc("Memory", "memory", memoryTrend, [
            "memory",
            "memoryTotal",
        ])}
        {@render rate("Network received", "networkIn", colors.in)}
        {@render rate("Disk writes", "diskWrite", colors.out)}
        {@render top("Top machines by CPU", "cpu")}
        {@render top("Top machines by memory", "memory")}
        {@render rate("Network sent", "networkOut", colors.out)}
    </div>
    <div
        class="mt-1 grid gap-1 sm:grid-cols-2 xl:flex-1 xl:grid-cols-4"
    >
        {@render stall("Disk I/O pressure", "ioPressure", "%")}
        {@render stall("CPU pressure", "cpuPressure", "%")}
        {@render stall("Memory pressure", "memoryPressure", "%")}
        {@render stall("Load (1 min)", "load", "", {
            critical: 0,
            warning: overloaded,
        })}
    </div>
</Frame>
