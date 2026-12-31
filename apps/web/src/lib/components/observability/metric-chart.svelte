<script lang="ts">
    import {
        bandwidth,
        barSpans,
        bridgeGaps,
        bytes,
        byteTicks,
        cores,
        count,
        duration,
        percent,
        perSecond,
        requests,
        stackPoints,
        valueAt,
        type ChartSeries,
        type MetricUnit,
    } from "$lib/observability";
    import CanvasChart from "./canvas-chart.svelte";
    import ChartSkeleton from "./chart-skeleton.svelte";
    import { metricChartSync } from "./chart-sync";
    import {
        areaY,
        crosshair,
        defineChart,
        lineY,
        rect,
        ruleX,
        ruleY,
        text,
        type ChartInteractionController,
        type ChartPoint,
    } from "@tanstack/charts";
    import { cursorHost } from "@tanstack/charts/cursor";
    import { d3Curve } from "@tanstack/charts/d3/shape";
    import { decorative } from "@tanstack/charts/mark/decorative";
    import { scaleLinear } from "@tanstack/charts/scales/linear";
    import { tooltip } from "@tanstack/charts/tooltip";
    import { portal } from "@tanstack/charts/tooltip/portal";
    import { curveMonotoneX } from "d3-shape";

    let {
        series,
        start,
        end,
        unit = "percent",
        max,
        compact = false,
        fill = false,
        loading = false,
        tooltipRows = 16,
        markers = [],
        hoveredMachine = $bindable(""),
        pickLines = true,
        onselecttime,
        class: compactClass = "h-10 w-full",
        stacked: stackedAreas = false,
        bars = false,
        legend = false,
    }: {
        series: ChartSeries[];
        start: number;
        end: number;
        unit?: MetricUnit;
        max?: number;
        compact?: boolean;
        fill?: boolean;
        loading?: boolean;
        tooltipRows?: number;
        markers?: { key: string; time: number; label: string }[];
        hoveredMachine?: string;
        /** Hovering or clicking a line highlights its series. */
        pickLines?: boolean;
        onselecttime?: (time: number) => void;
        /** Size of a compact chart. */
        class?: string;
        /** Draw the series as stacked bands, in the given order from the bottom. */
        stacked?: boolean;
        /** Draw the series as stacked bars, one per sample, for things that are counted. */
        bars?: boolean;
        /** A row under the chart with each series' value at the shared cursor, or its latest. */
        legend?: boolean;
    } = $props();

    type Row = { time: number; value: number | null };

    // Smooth, but still through every sample and never past one, so peaks keep their real height.
    const curve = d3Curve(curveMonotoneX);

    const sync = metricChartSync();

    const cursor = sync?.cursor;

    // Synced charts share the crosshair, but only the chart under the pointer shows a tooltip.
    let pointerInside = $state(false);

    const format = $derived(
        {
            percent,
            bytes,
            rate: bandwidth,
            requests,
            duration,
            count,
            perSecond,
            cores,
        }[unit],
    );

    // Byte axes tick on binary units so labels read 1 KiB, 2 KiB rather than 1,000 B, 2 KiB.
    const yTicks = $derived.by(() => {
        if (max || (unit !== "bytes" && unit !== "rate"))
            return undefined;

        const peak = series.reduce(
            (highest, item) =>
                item.points.reduce(
                    (top, point) => Math.max(top, point.value ?? 0),
                    highest,
                ),
            0,
        );

        return peak > 0 ? byteTicks(peak, 3) : undefined;
    });

    const hasData = $derived(
        series.some((item) =>
            item.points.some((point) => point.value !== null),
        ),
    );

    function time(value: number) {
        return new Date(value).toLocaleString(
            undefined,
            end - start > 86400
                ? { month: "short", day: "numeric", hour: "2-digit" }
                : { hour: "2-digit", minute: "2-digit" },
        );
    }

    function dimmed(item: ChartSeries) {
        return !!hoveredMachine && item.machineKey !== hoveredMachine;
    }

    type TooltipRow = {
        label: string;
        value: string;
        color: string;
        active: boolean;
    };

    // Dozens of rows overflow the screen, so keep the hovered line plus the highest ones.
    function capRows(rows: TooltipRow[]) {
        if (rows.length <= tooltipRows) return rows;

        const kept = rows.slice(0, tooltipRows);
        const active = rows.find((row) => row.active);

        if (active && !kept.includes(active))
            kept[kept.length - 1] = active;

        return [
            ...kept,
            {
                label: `+${rows.length - kept.length} more`,
                value: "",
                color: "transparent",
                active: false,
            },
        ];
    }

    const bridged = $derived(
        series.map((item) => bridgeGaps(item.points)),
    );

    const stacked = $derived(stackedAreas || bars);

    // Stacked charts draw each series on top of the ones before it
    const bands = $derived(stacked ? stackPoints(bridged) : []);

    const drawn = $derived(
        stacked
            ? bands.map((band) =>
                  band.map((point) => ({
                      time: point.time,
                      value: point.high,
                  })),
              )
            : bridged,
    );

    /** A series' own value at a time; on a stacked chart the drawn line is the running total instead. */
    function ownValue(index: number, at: number) {
        return valueAt(bridged[index] ?? [], at);
    }

    function latest(index: number) {
        return (
            bridged[index]?.findLast((point) => point.value !== null)
                ?.value ?? null
        );
    }

    // The longest value each series can show, which the legend keeps room for so hovering never moves it.
    const longestValues = $derived(
        legend
            ? bridged.map((points) =>
                  points.reduce((longest, point) => {
                      const value = format(point.value);

                      return value.length > longest.length
                          ? value
                          : longest;
                  }, format(null)),
              )
            : [],
    );

    // Each series is its own mark so it keeps its own color, dash and hover opacity.
    const lines = $derived(
        series.map((item, index) =>
            lineY<Row>(drawn[index] ?? [], {
                id: item.key,
                x: "time",
                y: "value",
                curve,
                // Grouped focus dedupes by series, so every line needs its own group.
                z: () => item.key,
                stroke: item.color,
                strokeWidth: compact ? 1.5 : 2,
                // Bars keep an unseen line, which is what the pointer and tooltip focus.
                strokeOpacity: bars ? 0 : dimmed(item) ? 0.15 : 1,
                strokeDasharray: item.dashed ? "4 3" : undefined,
            }),
        ),
    );

    // Decorative, so the fill under a line never adds a second tooltip row for it.
    const areas = $derived(
        bars
            ? series.map((item, index) =>
                  decorative(
                      rect(barSpans(bands[index] ?? []), {
                          // An inset would trim the height too, and hide a thin band of errors.
                          x1: (bar) =>
                              bar.time - (bar.time - bar.from) * 0.88,
                          x2: (bar) =>
                              bar.time + (bar.to - bar.time) * 0.88,
                          y1: "low",
                          y2: "high",
                          inset: 0,
                          fill: item.color,
                          fillOpacity: 0.8,
                      }),
                  ),
              )
            : stacked
              ? series.map((item, index) =>
                    decorative(
                        areaY(bands[index] ?? [], {
                            x: "time",
                            y1: "low",
                            y2: "high",
                            curve,
                            fill: item.color,
                            fillOpacity: 0.35,
                        }),
                    ),
                )
              : fill
                ? series.map((item, index) =>
                      decorative(
                          areaY<Row>(bridged[index] ?? [], {
                              x: "time",
                              y: "value",
                              curve,
                              fill: item.color,
                              fillOpacity: 0.2,
                          }),
                      ),
                  )
                : [],
    );

    const seriesByKey = $derived(
        new Map(series.map((item) => [item.key, item])),
    );

    const isLate = (milliseconds: number) =>
        milliseconds > (start + end) * 500;

    const definition = $derived(
        defineChart({
            marks: [
                // Keeps zero in the inferred y domain, like a baseline.
                ruleY([0], { strokeOpacity: compact ? 0 : 0.15 }),
                ...areas,
                ...lines,
                ruleX(markers, {
                    x: "time",
                    strokeOpacity: 0.6,
                    strokeDasharray: "2 3",
                }),
                decorative(
                    text(markers, {
                        x: "time",
                        y: () => 1,
                        yScale: "marker",
                        text: "label",
                        // Labels past the middle read leftwards, or the plot's edge would clip them.
                        anchor: (marker) =>
                            isLate(marker.time) ? "end" : "start",
                        dx: (marker) =>
                            isLate(marker.time) ? -4 : 4,
                        dy: 6,
                        fontSize: 10,
                    }),
                ),
                crosshair({
                    x: { strokeDasharray: "4 4" },
                    y: false,
                }),
            ],
            scales: {
                x: {
                    scale: scaleLinear().domain([
                        start * 1000,
                        end * 1000,
                    ]),
                    axis: {
                        line: false,
                        ticks: { count: 3, size: 0, format: time },
                    },
                },
                y: {
                    scale: yTicks
                        ? scaleLinear().domain([
                              0,
                              yTicks.at(-1) ?? 0,
                          ])
                        : max
                          ? scaleLinear().domain([0, max])
                          : scaleLinear,
                    nice: !max && !yTicks,
                    grid: true,
                    axis: {
                        line: false,
                        // The axis accepts either a count or exact values, never both.
                        ticks: {
                            ...(yTicks
                                ? { values: yTicks }
                                : { count: 3 }),
                            size: 0,
                            format,
                        },
                    },
                },
                // Fixed 0..1 scale that pins marker labels to the top of the plot.
                marker: {
                    channel: "y",
                    scale: scaleLinear().domain([0, 1]),
                    axis: false,
                },
            },
            guides: !compact,
            clip: true,
            margin: compact ? 2 : undefined,
            // Compact charts still join the shared cursor, so hovering any of them moves every chart.
            pointer: true,
            keyboard: !compact,
            focus: "group-x",
            maxFocusDistance: Number.POSITIVE_INFINITY,
            focusRing: { radius: 3, strokeWidth: 1.5 },
            cursor: cursor
                ? {
                      use: cursorHost,
                      controller: cursor,
                      mode: "focus",
                      match: "x",
                  }
                : undefined,
            tooltip:
                cursor && !pointerInside
                    ? false
                    : {
                          use: tooltip,
                          portal,
                          sticky: false,
                          anchor: "pointer",
                          placement: [
                              "right",
                              "left",
                              "bottom",
                              "top",
                          ],
                          offset: 12,
                          content: (points) => ({
                              title: time(
                                  Number(points[0]?.xValue ?? 0),
                              ),
                              rows: capRows(
                                  points
                                      .flatMap((point) => {
                                          const index =
                                              series.findIndex(
                                                  (item) =>
                                                      item.key ===
                                                      point.markId,
                                              );

                                          const item = series[index];

                                          return item
                                              ? [
                                                    {
                                                        item,
                                                        value: stacked
                                                            ? ownValue(
                                                                  index,
                                                                  Number(
                                                                      point.xValue,
                                                                  ),
                                                              )
                                                            : Number(
                                                                  point.yValue,
                                                              ),
                                                    },
                                                ]
                                              : [];
                                      })
                                      .toSorted(
                                          (a, b) =>
                                              (b.value ?? 0) -
                                              (a.value ?? 0),
                                      )
                                      .map(({ item, value }) => ({
                                          label: item.label,
                                          value: format(value),
                                          color: item.color,
                                          active:
                                              !!hoveredMachine &&
                                              item.machineKey ===
                                                  hoveredMachine,
                                      })),
                              ),
                          }),
                      },
        }),
    );

    let interaction:
        | ChartInteractionController<Row, number, number>
        | undefined;

    let focused: readonly ChartPoint<Row, number, number>[] = [];

    let pinned = $state("");

    function nearestLine(event: PointerEvent) {
        if (!pickLines) return "";

        const position = interaction?.clientToScene(
            event.clientX,
            event.clientY,
        );

        if (!position) return "";
        let nearest = "";
        // Only counts as hovering a line when the pointer is within a few pixels of it.
        let distance = 8;

        for (const point of focused) {
            const machine = seriesByKey.get(point.markId)?.machineKey;
            const delta = Math.abs(point.y - position.y);

            if (machine && delta < distance) {
                distance = delta;
                nearest = machine;
            }
        }

        return nearest;
    }

    let wrapper: HTMLDivElement | undefined = $state();

    // Like Netdata: dragging across a chart zooms every synced chart to that window.
    let drag: { time: number; from: number; to: number } | undefined =
        $state();

    function pointerX(event: PointerEvent) {
        return (
            event.clientX -
            (wrapper?.getBoundingClientRect().left ?? 0)
        );
    }

    function startDrag(event: PointerEvent) {
        const time = focused[0]?.xValue;

        if (sync?.range && event.button === 0 && time !== undefined)
            drag = {
                time: Number(time),
                from: pointerX(event),
                to: pointerX(event),
            };
    }

    function hover(event: PointerEvent) {
        hoveredMachine = nearestLine(event) || pinned;

        if (drag) drag.to = pointerX(event);
    }

    function select(event: PointerEvent) {
        const dragged = drag;
        drag = undefined;
        const end = focused[0]?.xValue;

        // Shorter than a few pixels or a single sample is a click, not a zoom.
        if (
            dragged &&
            end !== undefined &&
            Number(end) !== dragged.time &&
            Math.abs(dragged.to - dragged.from) > 8
        ) {
            sync?.range?.zoom(dragged.time, Number(end));

            return;
        }

        const line = nearestLine(event);
        pinned = line === pinned ? "" : line;
        hoveredMachine = pinned;
        const time = focused[0]?.xValue;

        if (time) onselecttime?.(Number(time));
    }
</script>

{#if hasData}
    {#if compact}
        <div
            role="presentation"
            class={compactClass}
            onpointerenter={() => (pointerInside = true)}
            onpointerleave={() => (pointerInside = false)}
        >
            <CanvasChart
                {definition}
                ariaLabel={series
                    .map((item) => item.label)
                    .join(", ")}
                class="size-full"
            />
        </div>
    {:else}
        <div
            role="presentation"
            bind:this={wrapper}
            class="relative h-40 min-w-0 w-full select-none text-xs text-muted-foreground sm:h-48 [--ts-chart-tooltip-background:var(--popover)] [--ts-chart-tooltip-border-radius:var(--radius)] [--ts-chart-tooltip-border:1px_solid_var(--border)] [--ts-chart-tooltip-color:var(--popover-foreground)]"
            onpointerenter={() => (pointerInside = true)}
            onpointerdown={startDrag}
            onpointermove={hover}
            onpointerup={select}
            ondblclick={() => sync?.range?.reset()}
            onpointerleave={() => {
                drag = undefined;
                pointerInside = false;
                hoveredMachine = pinned;
            }}
        >
            <CanvasChart
                {definition}
                ariaLabel={series
                    .map((item) => item.label)
                    .join(", ")}
                class="size-full"
                onRender={(context) =>
                    (interaction = context.interaction)}
                onFocusGroupChange={(points) => (focused = points)}
            />
            {#if drag}
                <div
                    aria-hidden="true"
                    class="pointer-events-none absolute inset-y-0 border-x border-primary/40 bg-primary/10"
                    style:left={`${Math.min(drag.from, drag.to)}px`}
                    style:width={`${Math.abs(drag.to - drag.from)}px`}
                ></div>
            {/if}
        </div>
        {#if legend}
            {@const hovered = sync?.time ?? null}
            <div
                class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
            >
                {#each series as item, index (item.key)}
                    <span class="flex items-center gap-1.5">
                        <span
                            class="size-2 rounded-full"
                            style:background={item.color}
                        ></span>
                        <span class="text-muted-foreground">
                            {item.label}
                        </span>
                        <span
                            class="grid font-medium tabular-nums *:[grid-area:1/1]"
                        >
                            <span
                                aria-hidden="true"
                                class="invisible"
                            >
                                {longestValues[index]}
                            </span>
                            <span>
                                {format(
                                    hovered === null
                                        ? latest(index)
                                        : ownValue(index, hovered),
                                )}
                            </span>
                        </span>
                    </span>
                {/each}
                <span
                    class="ml-auto grid text-right text-muted-foreground tabular-nums *:[grid-area:1/1]"
                >
                    <span aria-hidden="true" class="invisible">
                        {time(end * 1000)}
                    </span>
                    <span>
                        {hovered === null ? "Latest" : time(hovered)}
                    </span>
                </span>
            </div>
        {/if}
    {/if}
{:else if loading}
    <ChartSkeleton
        label="Loading chart"
        {compact}
        {legend}
        class={compact ? compactClass : undefined}
    />
{:else}
    <div
        class={compact
            ? `flex items-center justify-center text-xs text-muted-foreground ${compactClass}`
            : "flex h-40 items-center justify-center text-sm text-muted-foreground sm:h-48"}
    >
        {compact ? "No data" : "No samples in this time range"}
    </div>
{/if}
