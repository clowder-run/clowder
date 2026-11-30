import { rangePresets } from "@clowder/api/observability";
import { atLeastAMinute, zoomWindow } from "$lib/observability";
import { parseAsInteger, parseAsStringLiteral, useQueryStates } from "nuqs-svelte";

/** URL-backed time range shared by every observability view; call during component init. */
export function useObservabilityRange() {
    const filters = useQueryStates(
        {
            range: parseAsStringLiteral(rangePresets).withDefault("1h"),
            from: parseAsInteger,
            to: parseAsInteger,
        },
        { shallow: true, scroll: false },
    );

    // A custom from/to pair in the URL overrides the preset; one shorter than a minute is widened.
    const custom = () =>
        filters.from.current && filters.to.current && filters.to.current > filters.from.current
            ? atLeastAMinute(filters.from.current, filters.to.current)
            : null;

    return {
        filters,
        get custom() {
            return custom();
        },
        get value() {
            return custom() ?? filters.range.current;
        },
        /** Zoom every chart to a window picked on one of them (chart times are milliseconds). */
        zoom(start: number, end: number) {
            void filters.set(zoomWindow(start, end));
        },
        /** Back to the live preset. */
        reset() {
            void filters.set({ from: null, to: null });
        },
    };
}

export type ObservabilityRangeState = ReturnType<typeof useObservabilityRange>;
