import { createChartCursor, type ChartCursorController } from "@tanstack/charts/cursor";
import { getContext, setContext } from "svelte";
import { createSubscriber } from "svelte/reactivity";
import type { ObservabilityRangeState } from "./range";

const key = Symbol("metric-chart-cursor");

type ChartSync = {
    cursor: ChartCursorController<number, number>;
    range: ObservabilityRangeState | undefined;
    /** The timestamp (ms) under the cursor on any synced chart, or null when nothing is hovered. */
    readonly time: number | null;
};

/**
 * Links the hover cursor of every MetricChart rendered below the caller, matched by timestamp.
 * With a URL-backed range, dragging across any chart zooms all of them to that window.
 */
export function syncMetricCharts(range?: ObservabilityRangeState) {
    const cursor = createChartCursor<number, number>();
    const subscribe = createSubscriber((update) => cursor.subscribe(update));

    setContext<ChartSync>(key, {
        cursor,
        range,
        get time() {
            subscribe();

            return cursor.getState()?.value?.x ?? null;
        },
    });
}

export function metricChartSync() {
    return getContext<ChartSync | undefined>(key);
}
