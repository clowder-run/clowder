import { ORPCError } from "@orpc/client";
import {
    metricNames,
    unpackSeries,
    type ClusterObservability,
    type MetricName,
    type MachineMetricName,
    type MetricPoint,
    type MetricSeries,
    type ObservabilityContainer,
    type ObservabilityService,
    type PackedMetricSeries,
} from "@clowder/api/observability";
import { ago } from "../format";

export type ClusterData = ClusterObservability & {
    id: string;
    name: string;
    /** Each healthy metric's own window end (seconds), bounded in `metricEnd` so SWR hits work without letting stuck metrics live forever. */
    metricEnds?: Partial<Record<MachineMetricName, number>>;
};

export type Loaded<T> = { data: T | undefined; error: Error | null; isPending: boolean };

export type MetricResult = {
    start: number;
    end: number;
    step: number;
    series: MetricSeries[];
};

/** Query `select` that rebuilds timestamped points from the packed wire format. */
export function unpackMetric<T extends { series: PackedMetricSeries[] }>(
    data: T,
): Omit<T, "series"> & Pick<MetricResult, "series"> {
    return { ...data, series: data.series.map(unpackSeries) };
}

/** Merge the per-procedure queries of one cluster into the shape the charts consume, so each chart fills in as its metric arrives. */
export function assembleCluster(
    cluster: { id: string; name: string },
    machines: Loaded<ClusterObservability["machines"]>,
    services: Loaded<ObservabilityService[]>,
    metrics: Loaded<MetricResult>[],
    names: readonly MachineMetricName[] = metricNames,
): ClusterData {
    const loaded = metrics.flatMap((query) => (query.data ? [query.data] : []));

    const uninitialized = [machines, services, ...metrics].some(
        ({ error }) => error instanceof ORPCError && error.code === "PRECONDITION_FAILED",
    );

    const metricEnds: Partial<Record<MachineMetricName, number>> = {};

    const result: ClusterData = {
        ...cluster,
        available: loaded.length > 0,
        start: Math.min(...loaded.map((window) => window.start), Infinity),
        end: Math.max(...loaded.map((window) => window.end), 0),
        step: loaded.length ? Math.min(...loaded.map((window) => window.step)) : 15,
        machines: machines.data ?? [],
        services: services.data ?? [],
        metrics: {},
        metricEnds,
        unavailable: [
            ...(machines.error ? ["Machine inventory"] : []),
            ...(services.error ? ["Service inventory"] : []),
        ],
    };

    names.forEach((name, index) => {
        const query = metrics[index];

        if (query?.data) {
            result.metrics[name] = query.data.series;

            // Failed background refreshes keep previous query.data; omit their end so they expire against cluster.end.
            if (!query.error) metricEnds[name] = query.data.end;
        } else if (query?.error) {
            result.unavailable.push(name);
        }
    });

    if (uninitialized) result.reason = "uninitialized";
    else if (!result.available && metrics.every((query) => !query.isPending))
        result.reason = "unreachable";

    return result;
}

export type MachineData = {
    key: string;
    id: string;
    name: string;
    cluster: ClusterData;
    color: string;
};

export type ChartSeries = {
    key: string;
    machineKey?: string;
    label: string;
    color: string;
    dashed?: boolean;
    points: MetricPoint[];
};

type Usage = {
    cpu: number | null;
    /** Cores; null when any container is unlimited. */
    cpuLimit: number | null;
    /** Of the CPU limit, or of machine cores when unlimited. */
    cpuPercent: number | null;
    memory: number | null;
    /** Bytes; null when any container is unlimited. */
    memoryLimit: number | null;
    /** Of the memory limit, or of machine memory when unlimited. */
    memoryPercent: number | null;
    networkIn: number | null;
    networkOut: number | null;
    restarts: number;
    oomKilled: number;
};

export type ContainerRow = Omit<ObservabilityContainer, "oomKilled"> & Usage & { key: string };

export type ServiceRow = Omit<ObservabilityService, "containers"> &
    Usage & {
        key: string;
        color: string;
        clusterId: string;
        clusterName: string;
        /** Machine ID when the rows are filtered to one machine, otherwise "". */
        scope: string;
        containers: ContainerRow[];
        running: number;
        unhealthy: number;
        machines: string[];
    };

/** Each machine's `name` samples, on one grid across their clusters' scrape intervals. */
function machinePoints(machines: MachineData[], name: MachineMetricName) {
    return onSharedGrid(
        machines.map((machine) => metric(machine.cluster, name, machine.id)),
        machines.map((machine) => machine.cluster.step),
    );
}

/** A metric summed over machines, point by point. */
export function totalPoints(machines: MachineData[], name: MachineMetricName) {
    return sumPoints(machinePoints(machines, name));
}

export function averagePoints(machines: MachineData[], name: MachineMetricName) {
    const totals = new Map<number, { sum: number; count: number }>();

    for (const points of machinePoints(machines, name))
        for (const point of points) {
            const total = totals.get(point.time) ?? { sum: 0, count: 0 };

            if (point.value !== null) {
                total.sum += point.value;
                total.count += 1;
            }

            totals.set(point.time, total);
        }

    return [...totals]
        .sort(([a], [b]) => a - b)
        .map(([time, { sum, count }]) => ({ time, value: count ? sum / count : null }));
}

/** `scale × used ÷ capacity` at each timestamp both have, e.g. CPU or memory percent over time. */
export function ratioPoints(used: MetricPoint[], capacity: MetricPoint[], scale: number) {
    const totals = new Map(capacity.map((point) => [point.time, point.value]));

    return used.map((point) => {
        const total = totals.get(point.time);

        return {
            time: point.time,
            value: point.value !== null && total ? (scale * point.value) / total : null,
        };
    });
}

/**
 * Stacks series bottom to top, giving each its [low, high] band at every timestamp. A series missing a
 * sample counts as 0 so the stack keeps its shape; a timestamp no series reported stays a gap.
 */
export function stackPoints(series: MetricPoint[][]) {
    const times = [...new Set(series.flatMap((points) => points.map((point) => point.time)))].sort(
        (a, b) => a - b,
    );

    const reported = new Set(
        series.flatMap((points) =>
            points.flatMap((point) => (point.value === null ? [] : [point.time])),
        ),
    );

    const base = new Map<number, number>();

    return series.map((points) => {
        const values = new Map(points.map((point) => [point.time, point.value]));

        return times.map((time) => {
            if (!reported.has(time)) return { time, low: null, high: null };

            const low = base.get(time) ?? 0;
            const high = low + (values.get(time) ?? 0);
            base.set(time, high);

            return { time, low, high };
        });
    });
}

/**
 * Where each band's bar starts and ends: halfway to the samples beside it, but never wider than the
 * usual step, so bars don't stretch over missing samples or overlap the newest one, which is off the grid.
 */
export function barSpans<T extends { time: number }>(points: T[]) {
    const gaps = points.slice(1).map((point, index) => point.time - (points[index]?.time ?? 0));
    const step = gaps.toSorted((a, b) => a - b)[Math.floor(gaps.length / 2)] ?? 0;

    return points.map((point, index) => ({
        ...point,
        from: point.time - Math.min(step, gaps[index - 1] ?? step) / 2,
        to: point.time + Math.min(step, gaps[index] ?? step) / 2,
    }));
}

/** The sample in effect at `time` (the last one at or before it). */
export function valueAt(points: MetricPoint[], time: number) {
    return points.findLast((point) => point.time <= time)?.value ?? null;
}

/** Last sample minus the first one, or null without two samples. */
export function rangeChange(points: MetricPoint[]) {
    const values = points.flatMap((point) => (point.value === null ? [] : [point.value]));

    const [first, ...rest] = values;
    const last = rest.at(-1);

    return first === undefined || last === undefined ? null : last - first;
}

export function spanText(seconds: number) {
    if (seconds < 3600) return `${Math.round(seconds / 60)} min`;

    return seconds < 172800
        ? `${Math.round(seconds / 3600)} h`
        : `${Math.round(seconds / 86400)} d`;
}

/** A dragged chart window in milliseconds, as the whole seconds the URL range stores. */
export function zoomWindow(start: number, end: number) {
    return atLeastAMinute(
        Math.floor(Math.min(start, end) / 1000),
        Math.ceil(Math.max(start, end) / 1000),
    );
}

/** A range widened evenly on both sides to the API's shortest custom range, one minute. */
export function atLeastAMinute(from: number, to: number) {
    const missing = Math.max(0, 60 - (to - from));

    return { from: from - Math.floor(missing / 2), to: to + Math.ceil(missing / 2) };
}

/** Splits a formatted value like "11.1 MiB/s" or "20.8%" into its number and unit. */
export function splitUnit(text: string) {
    const [, number = text, unit = ""] = /^(.*?)\s*([^\d\s.,—-]*)$/.exec(text) ?? [];

    return { number, unit };
}

export function percent(value: number | null | undefined) {
    if (value == null) return "—";

    // Below 1%, significant digits, so an idle service's axis doesn't read 0% at every tick.
    const digits =
        Math.abs(value) < 1 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 1 };

    return `${value.toLocaleString(undefined, digits)}%`;
}

export function bytes(value: number | null | undefined) {
    if (value == null) return "—";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];

    const index = Math.min(
        4,
        Math.max(0, Math.floor(Math.log2(Math.max(1, Math.abs(value))) / 10)),
    );

    return `${(Math.abs(value) / 1024 ** index).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[index]}`;
}

/**
 * Axis ticks for byte values that land on round binary units (1 KiB, 2 KiB, ...) instead of
 * decimal ones (1,000 B, 2,000 B), which format as uneven KiB labels.
 */
export function byteTicks(max: number, count: number) {
    let unit = 1024 ** Math.min(4, Math.max(0, Math.floor(Math.log2(max) / 10)));

    const stepIn = (size: number) => {
        const rough = max / size / count;
        const magnitude = 10 ** Math.floor(Math.log10(rough));

        return ([1, 2, 5].find((factor) => factor * magnitude >= rough) ?? 10) * magnitude * size;
    };

    let step = stepIn(unit);

    // 800 B would round up to a "1,000 B" top tick, so count in the next unit instead.
    if (Math.ceil(max / step) * step >= 1000 * unit && unit < 1024 ** 4) {
        unit *= 1024;
        step = stepIn(unit);
    }

    return Array.from({ length: Math.ceil(max / step) + 1 }, (_, index) => index * step);
}

export function bandwidth(value: number | null | undefined) {
    return value == null ? "—" : `${bytes(value)}/s`;
}

export function requests(value: number | null | undefined) {
    return value == null
        ? "—"
        : `${value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 2 : 0 })} req/s`;
}

export function count(value: number | null | undefined) {
    return value == null ? "—" : value.toLocaleString(undefined, { maximumFractionDigits: 0 });
}

export function perSecond(value: number | null | undefined) {
    return value == null
        ? "—"
        : `${value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 2 : 0 })}/s`;
}

export function cores(value: number | null | undefined) {
    if (value == null) return "—";

    return `${value.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${value === 1 ? "core" : "cores"}`;
}

export type MetricUnit =
    | "percent"
    | "bytes"
    | "rate"
    | "requests"
    | "duration"
    | "count"
    | "perSecond"
    | "cores";

export function duration(seconds: number | null | undefined) {
    if (seconds == null) return "—";

    return seconds < 1
        ? `${(seconds * 1000).toLocaleString(undefined, { maximumFractionDigits: 0 })} ms`
        : `${seconds.toLocaleString(undefined, { maximumFractionDigits: 2 })} s`;
}

/**
 * A per-second rate's total over the range from `start` (seconds), as Σ rate × the time each
 * sample covers: the step before it, cut at `start` and at the previous sample (the newest one
 * trails the grid by less than a step). Close to the counter's increase, without asking the
 * server for it. Null without any sample.
 */
export function rateTotal(points: MetricPoint[], start: number, step: number) {
    let total: number | null = null;
    let covered = start * 1000;

    for (const point of points) {
        const from = Math.max(covered, point.time - step * 1000);

        if (point.value !== null && point.time > from)
            total = (total ?? 0) + (point.value * (point.time - from)) / 1000;
        covered = Math.max(covered, point.time);
    }

    return total;
}

/**
 * Series stepped `steps[i]` seconds apart (clusters scrape at different intervals) on one grid:
 * every time any of them has, each reading its sample in effect then, never one a step old. Added
 * or compared point by point, a slower cluster then counts at the faster one's timestamps too.
 */
export function onSharedGrid(series: MetricPoint[][], steps: number[]): MetricPoint[][] {
    const times = [...new Set(series.flat().map((point) => point.time))].sort((a, b) => a - b);

    return series.map((points, index) => {
        const step = (steps[index] ?? 0) * 1000;
        let at = -1;

        return times.flatMap((time) => {
            while ((points[at + 1]?.time ?? Infinity) <= time) at++;
            const point = points[at];

            return point && time - point.time < step ? [{ time, value: point.value }] : [];
        });
    });
}

/** Point-wise maximum, e.g. the slowest of several clusters' latencies; gaps as in sumPoints. */
export function maxPoints(series: (MetricPoint[] | undefined)[]): MetricPoint[] {
    const peaks = new Map<number, number | null>();

    for (const points of series)
        for (const point of points ?? [])
            peaks.set(
                point.time,
                point.value === null
                    ? (peaks.get(point.time) ?? null)
                    : Math.max(peaks.get(point.time) ?? -Infinity, point.value),
            );

    return [...peaks].sort(([a], [b]) => a - b).map(([time, value]) => ({ time, value }));
}

/**
 * `part` on `total`'s timestamps. A status class with no responses has no series at all, so it
 * reads 0 wherever the total has traffic instead of a gap.
 */
export function partPoints(part: MetricPoint[] | undefined, total: MetricPoint[]): MetricPoint[] {
    const values = new Map((part ?? []).map((point) => [point.time, point.value]));

    return total.map(({ time, value }) => ({
        time,
        value: values.get(time) ?? (value === null ? null : 0),
    }));
}

/** Percent of responses that weren't 5xx. 4xx are the client's doing, so they don't count against it. */
export function successPoints(errors: MetricPoint[] | undefined, total: MetricPoint[]) {
    return ratioPoints(partPoints(errors, total), total, 100).map(({ time, value }) => ({
        time,
        value: value === null ? null : 100 - value,
    }));
}

/** Point-wise sum; a timestamp is a gap only when no series has a sample there. */
export function sumPoints(series: (MetricPoint[] | undefined)[]): MetricPoint[] {
    const totals = new Map<number, number | null>();

    for (const points of series)
        for (const point of points ?? [])
            totals.set(
                point.time,
                point.value === null
                    ? (totals.get(point.time) ?? null)
                    : (totals.get(point.time) ?? 0) + point.value,
            );

    return [...totals].sort(([a], [b]) => a - b).map(([time, value]) => ({ time, value }));
}

/**
 * Carry the last sample across short interior runs of missing samples so sparse series (p95
 * latency, error rate on bursty traffic) still draw a line through the samples that
 * exist. Leading and trailing gaps stay gaps, and longer outages are preserved instead of papered over.
 */
export function bridgeGaps(points: MetricPoint[], maxGapMs = 5 * 60 * 1000): MetricPoint[] {
    const filled = points.map((point) => ({ ...point }));
    let anchor = -1;

    for (let index = 0; index < filled.length; index++) {
        const point = filled[index];

        if (!point || point.value === null) continue;

        const previous = anchor >= 0 ? filled[anchor] : undefined;

        if (previous && previous.value !== null) {
            const span = point.time - previous.time;

            if (index - anchor > 1 && span > 0 && span <= maxGapMs) {
                for (let gap = anchor + 1; gap < index; gap++) {
                    const missing = filled[gap];

                    if (missing) missing.value = previous.value;
                }
            }
        }

        anchor = index;
    }

    return filled;
}

export function metric(
    cluster: ClusterObservability,
    name: MachineMetricName,
    machineId?: string,
    serviceId = "",
    container?: string,
) {
    return sumPoints(
        (cluster.metrics[name] ?? []).flatMap((series) =>
            (machineId === undefined || series.machineId === machineId) &&
            series.serviceId === serviceId &&
            (container === undefined || series.container === container)
                ? [series.points]
                : [],
        ),
    );
}

// Matches the server's 10-minute SWR cache TTL so healthy cached responses stay valid when a
// fresher metric advances cluster.end, while a metric that stops advancing still expires.
const maxMetricEndLagSeconds = 10 * 60;

/**
 * The newest non-null sample if it is still current for a window ending at `end` (seconds).
 * Allows up to two steps of lag so a trailing null from an in-flight scrape or a scrape-boundary
 * offset doesn't blank gauges, while a stopped machine or stuck metric still clears.
 */
export function current(points: MetricPoint[] | undefined, end: number, step: number) {
    const last = points?.findLast((point) => point.value !== null);

    return last && end * 1000 - last.time <= step * 2 * 1000 ? last.value : null;
}

/** A metric's own window end when healthy, bounded so it cannot trail `cluster.end` indefinitely. */
export function metricEnd(cluster: ClusterData, name: MachineMetricName) {
    const own = cluster.metricEnds?.[name];

    return own === undefined ? cluster.end : Math.max(own, cluster.end - maxMetricEndLagSeconds);
}

export function machineValue(machine: MachineData, name: MetricName) {
    return current(
        metric(machine.cluster, name, machine.id),
        metricEnd(machine.cluster, name),
        machine.cluster.step,
    );
}

export function machineList(clusters: ClusterData[]): MachineData[] {
    const machines = clusters.flatMap((cluster) => {
        const names = new Map(cluster.machines.map((machine) => [machine.id, machine.name]));

        for (const series of Object.values(cluster.metrics))
            for (const item of series ?? [])
                if (!names.has(item.machineId)) names.set(item.machineId, item.machineId);

        return [...names].map(([id, name]) => ({
            key: `${cluster.id}:${id}`,
            id,
            name,
            cluster,
        }));
    });

    const colors = nameColors(machines.map((machine) => machine.name));

    return machines.map((machine) => ({
        ...machine,
        color: colors.get(machine.name) ?? seriesColor(machine.name),
    }));
}

/** Distinct colors for a set of names: hues are spread by sorted position (golden angle), so input order doesn't matter. */
export function nameColors(names: string[]) {
    return new Map(
        [...new Set(names)].sort().map((name, index) => [name, hueColor(index * 137.5 + 265)]),
    );
}

function hueColor(hue: number) {
    return `oklch(var(--series-lightness) var(--series-chroma) ${hue % 360})`;
}

/** A color derived only from `name`, so a machine or service looks the same in every chart. */
export function seriesColor(name: string) {
    // FNV-1a spreads similar names (clowder-monitoring-*) across the hue wheel.
    let hash = 2166136261;

    for (const character of name) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);

    return hueColor(hash >>> 0);
}

export function chartSeries(machines: MachineData[], name: MachineMetricName): ChartSeries[] {
    return machines.map((machine) => ({
        key: `${machine.key}:${name}`,
        machineKey: machine.key,
        label: `${machine.cluster.name} / ${machine.name}`,
        color: machine.color,
        dashed: name === "networkOut" || name === "diskWrite",
        points: metric(machine.cluster, name, machine.id),
    }));
}

export function chartSeriesRatio(
    machines: MachineData[],
    numerator: MachineMetricName,
    denominator: MachineMetricName,
): ChartSeries[] {
    return machines.map((machine) => {
        const total = new Map(
            metric(machine.cluster, denominator, machine.id).map((point) => [
                point.time,
                point.value,
            ]),
        );

        return {
            key: `${machine.key}:${numerator}/${denominator}`,
            machineKey: machine.key,
            label: `${machine.cluster.name} / ${machine.name}`,
            color: machine.color,
            points: metric(machine.cluster, numerator, machine.id).map((point) => {
                const value = total.get(point.time);

                return {
                    time: point.time,
                    value: point.value !== null && value ? (100 * point.value) / value : null,
                };
            }),
        };
    });
}

export function cpuModeSeries(machines: MachineData[], asPercent: boolean): ChartSeries[] {
    const series = machines.flatMap((machine) =>
        (machine.cluster.metrics.cpuMode ?? []).flatMap((item) =>
            item.machineId === machine.id && item.mode
                ? [{ ...item, mode: item.mode, step: machine.cluster.step }]
                : [],
        ),
    );

    const aligned = onSharedGrid(
        series.map((item) => item.points),
        series.map((item) => item.step),
    );

    const capacity = new Map(
        totalPoints(machines, "cores").map((point) => [point.time, point.value]),
    );

    const colors = nameColors(series.map((item) => item.mode));

    const order = ["user", "system", "nice", "iowait", "irq", "softirq", "steal"];
    const rank = (mode: string) => (order.includes(mode) ? order.indexOf(mode) : order.length);

    return [...colors]
        .toSorted(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
        .map(([mode, color]) => ({
            key: `cpuMode:${mode}`,
            label: mode,
            color,
            points: sumPoints(aligned.filter((_, index) => series[index]?.mode === mode)).map(
                (point) => {
                    // Samples are 100 × cores busy, like the cpu metric.
                    const busy = point.value === null ? null : point.value / 100;
                    const cores = capacity.get(point.time);

                    if (!asPercent) return { time: point.time, value: busy };

                    return {
                        time: point.time,
                        value: busy !== null && cores ? (100 * busy) / cores : null,
                    };
                },
            ),
        }));
}

/** Keep mount identities for charts and match capacity to the same filesystem, never another disk. */
export function filesystemRows(machines: MachineData[]) {
    return machines
        .flatMap((machine) =>
            (machine.cluster.metrics.filesystemTotal ?? []).flatMap((capacity) => {
                if (capacity.machineId !== machine.id || !capacity.mountpoint) return [];

                const used = machine.cluster.metrics.filesystemUsed?.find(
                    (series) =>
                        series.machineId === machine.id &&
                        series.device === capacity.device &&
                        series.mountpoint === capacity.mountpoint &&
                        series.fstype === capacity.fstype,
                );

                const totals = new Map(capacity.points.map((point) => [point.time, point.value]));

                const points = (
                    used?.points ?? capacity.points.map((point) => ({ ...point, value: null }))
                ).map((point) => {
                    const total = totals.get(point.time);

                    return {
                        time: point.time,
                        value: point.value !== null && total ? (100 * point.value) / total : null,
                    };
                });

                const at = (samples: MetricPoint[] | undefined, name: MachineMetricName) =>
                    current(samples, metricEnd(machine.cluster, name), machine.cluster.step);

                return [
                    {
                        // LayerChart treats brackets and dots in keys as nested property paths.
                        key: encodeURIComponent(
                            JSON.stringify([
                                machine.key,
                                capacity.device,
                                capacity.mountpoint,
                                capacity.fstype,
                            ]),
                        ).replaceAll(".", "%2E"),
                        machineKey: machine.key,
                        label: `${machine.cluster.name} / ${machine.name} · ${capacity.mountpoint}`,
                        color: seriesColor(`${machine.name} ${capacity.mountpoint}`),
                        device: capacity.device ?? "",
                        mountpoint: capacity.mountpoint,
                        fstype: capacity.fstype ?? "",
                        used: at(used?.points, "filesystemUsed"),
                        total: at(capacity.points, "filesystemTotal"),
                        percent: at(points, used ? "filesystemUsed" : "filesystemTotal"),
                        points,
                        usedPoints: used?.points ?? [],
                    },
                ];
            }),
        )
        .sort((a, b) => a.label.localeCompare(b.label) || a.device.localeCompare(b.device));
}

/** The busiest `limit` services by `rank`, so charts stay readable. */
export function topServices(
    rows: ServiceRow[],
    rank: (row: ServiceRow) => number | null,
    limit = 16,
) {
    return [...rows].sort((a, b) => (rank(b) ?? -1) - (rank(a) ?? -1)).slice(0, limit);
}

export const rankCpu = (row: ServiceRow) => row.cpu;

export const rankMemory = (row: ServiceRow) => row.memory;

export const rankTraffic = (row: ServiceRow) =>
    row.networkIn === null && row.networkOut === null
        ? null
        : (row.networkIn ?? 0) + (row.networkOut ?? 0);

const networkDirections = new Map<MetricName, string>([
    ["serviceNetworkIn", "RX"],
    ["serviceNetworkOut", "TX"],
]);

/** One line per service (all its containers combined) for the top services by `rank`. */
export function serviceSeries(
    clusters: ClusterData[],
    rows: ServiceRow[],
    names: MetricName[],
    rank: (row: ServiceRow) => number | null,
    limit = 16,
): ChartSeries[] {
    const top = topServices(rows, rank, limit);

    return names.flatMap((name) =>
        top.flatMap((row) => {
            const cluster = clusters.find((item) => item.id === row.clusterId);
            const direction = networkDirections.get(name) ?? "";

            return cluster
                ? [
                      {
                          key: `${row.key}:${name}`,
                          machineKey: row.key,
                          label:
                              names.length > 1 && direction
                                  ? `${row.name} · ${direction}`
                                  : row.name,
                          color: row.color,
                          // Send is only dashed when it shares a chart with receive.
                          dashed: name === "serviceNetworkOut" && names.length > 1,
                          points: metric(cluster, name, row.scope || undefined, row.id),
                      },
                  ]
                : [];
        }),
    );
}

export function sumMachines(machines: MachineData[], name: MetricName) {
    const values = machines.map((machine) => machineValue(machine, name));

    return values.length && values.every((value) => value !== null)
        ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
        : null;
}

export type UsageAmount = { used: number | null; total: number | null; percent: number | null };

export function usageAmount(used: number | null, total: number | null): UsageAmount {
    return { used, total, percent: used !== null && total ? (100 * used) / total : null };
}

/** What these machines use of what they have, with CPU in cores (the metric counts 100 per busy core). */
export function machinesUsage(machines: MachineData[]) {
    const cpu = sumMachines(machines, "cpu");

    return {
        cpu: usageAmount(cpu === null ? null : cpu / 100, sumMachines(machines, "cores")),
        memory: usageAmount(sumMachines(machines, "memory"), sumMachines(machines, "memoryTotal")),
        disk: usageAmount(sumMachines(machines, "disk"), sumMachines(machines, "diskTotal")),
    };
}

export type UsageDisplay = "percent" | "absolute";

/** What is used of the whole, with the unit once when both share it: `6.6 / 8 GiB`. */
export function usedOfTotal(
    used: number | null,
    total: number | null,
    format: (value: number | null) => string,
    separator = "/",
) {
    const [part, whole] = [format(used), format(total)];
    const { number, unit } = splitUnit(part);

    return `${unit === splitUnit(whole).unit ? number : part} ${separator} ${whole}`;
}

const usageLimits = {
    cpu: [65, 90],
    memory: [90, 97],
    disk: [85, 95],
} as const;

export function usageLevel(kind: keyof typeof usageLimits, value: number | null) {
    const [warning, critical] = usageLimits[kind];

    if (value !== null && value >= critical) return "critical";

    return value !== null && value >= warning ? "warning" : "normal";
}

function total(values: (number | null)[]) {
    return values.length && values.some((value) => value !== null)
        ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
        : null;
}

function limit(values: (number | null)[]) {
    return values.length && values.every((value) => value !== null) ? total(values) : null;
}

/**
 * One row per service with its containers nested. Metrics are matched to containers by machine and
 * Docker name; `machineKey` (cluster:machine) keeps only containers on that machine.
 */
export function serviceRows(clusters: ClusterData[], machineKey = ""): ServiceRow[] {
    const colors = nameColors(
        clusters.flatMap((cluster) => cluster.services.map((item) => item.name)),
    );

    return clusters.flatMap((cluster) =>
        cluster.services.flatMap((service) => {
            const at = (points: MetricPoint[], name: MachineMetricName) =>
                current(points, metricEnd(cluster, name), cluster.step);

            const scope = machineKey.startsWith(`${cluster.id}:`)
                ? machineKey.slice(cluster.id.length + 1)
                : "";

            if (machineKey && !scope) return [];

            const containers = service.containers.flatMap((item): ContainerRow[] => {
                if (scope && item.machineId !== scope) return [];

                const value = (name: MetricName) =>
                    at(metric(cluster, name, item.machineId, service.id, item.name), name);

                const cpu = value("serviceCpu");
                const memory = value("serviceMemory");

                const coreCapacity =
                    item.cpuLimit ?? at(metric(cluster, "cores", item.machineId), "cores");

                const capacity =
                    item.memoryLimit ??
                    at(metric(cluster, "memoryTotal", item.machineId), "memoryTotal");

                return [
                    {
                        ...item,
                        key: `${cluster.id}:${service.id}:${item.machineId}:${item.id || item.name}`,
                        cpu,
                        // The CPU metric counts 100 per busy core, so this is already a percentage.
                        cpuPercent: cpu !== null && coreCapacity ? cpu / coreCapacity : null,
                        memory,
                        memoryPercent:
                            memory !== null && capacity ? (100 * memory) / capacity : null,
                        networkIn: value("serviceNetworkIn"),
                        networkOut: value("serviceNetworkOut"),
                        oomKilled: item.oomKilled ? 1 : 0,
                    },
                ];
            });

            if (scope && !containers.length) return [];

            // Totals come from every series of the service, so they hold even if container names don't match.
            const value = (name: MetricName) =>
                at(metric(cluster, name, scope || undefined, service.id), name);

            const cpu = value("serviceCpu");
            const cpuLimit = limit(containers.map((item) => item.cpuLimit));
            const memory = value("serviceMemory");
            const memoryLimit = limit(containers.map((item) => item.memoryLimit));

            // Containers sharing a machine share its capacity, so each machine counts once.
            const machineIds = [...new Set(containers.map((item) => item.machineId))];

            const machineTotal = (name: MachineMetricName) =>
                limit(machineIds.map((id) => at(metric(cluster, name, id), name)));

            const coreCapacity = cpuLimit ?? machineTotal("cores");
            const memoryCapacity = memoryLimit ?? machineTotal("memoryTotal");

            return [
                {
                    id: service.id,
                    name: service.name,
                    resource: service.resource,
                    icon: service.icon,
                    key: `${cluster.id}:${service.id}`,
                    color: colors.get(service.name) ?? seriesColor(service.name),
                    clusterId: cluster.id,
                    clusterName: cluster.name,
                    scope,
                    containers,
                    running: containers.filter((item) => item.running).length,
                    unhealthy: containers.filter((item) => item.health === "unhealthy").length,
                    machines: [...new Set(containers.map((item) => item.machineName))],
                    cpu,
                    cpuLimit,
                    cpuPercent: cpu !== null && coreCapacity ? cpu / coreCapacity : null,
                    memory,
                    memoryLimit,
                    memoryPercent:
                        memory !== null && memoryCapacity ? (100 * memory) / memoryCapacity : null,
                    networkIn: value("serviceNetworkIn"),
                    networkOut: value("serviceNetworkOut"),
                    restarts: containers.reduce((sum, item) => sum + item.restarts, 0),
                    oomKilled: containers.reduce((sum, item) => sum + item.oomKilled, 0),
                },
            ];
        }),
    );
}

/** A container's name, or its short ID without one. */
export function containerLabel({ id, name }: Pick<ContainerRow, "id" | "name">) {
    return name || id.slice(0, 12);
}

/**
 * One row per container, in the shape the services table sorts, filters and draws. A service without
 * any keeps its own row, so the problem still shows.
 */
export function containerRows(services: ServiceRow[]): ServiceRow[] {
    return services.flatMap((service) =>
        service.containers.length
            ? service.containers.map((container) => ({
                  ...service,
                  ...container,
                  name: containerLabel(container),
                  containers: [container],
                  running: Number(container.running),
                  unhealthy: Number(container.health === "unhealthy"),
                  machines: [container.machineName],
              }))
            : [service],
    );
}

export type Health = { level: "ok" | "warning" | "error"; reason: string };

const recentRestartMs = 60 * 60 * 1000;

const plural = (amount: number, noun: string) => `${amount} ${noun}${amount === 1 ? "" : "s"}`;

/** Restart counts never reset, so only a container that restarted within the hour is a live problem. */
function restartedRecently(container: ContainerRow, now: number) {
    if (!container.restarts) return false;

    if (container.state === "restarting") return true;

    return (
        container.startedAt !== null &&
        now - new Date(container.startedAt).getTime() < recentRestartMs
    );
}

export function containerHealth(container: ContainerRow, now: number): Health {
    const unhealthy = container.health === "unhealthy";

    const state =
        container.running && container.startedAt
            ? `${container.state} · started ${ago(container.startedAt, now)}`
            : container.state;

    const reason = [
        state,
        container.oomKilled ? "OOM killed" : "",
        unhealthy ? "Unhealthy" : "",
        container.restarts ? plural(container.restarts, "restart") : "",
    ]
        .filter(Boolean)
        .join(" · ");

    if (unhealthy || container.oomKilled) return { level: "error", reason };

    return {
        level: !container.running || restartedRecently(container, now) ? "warning" : "ok",
        reason,
    };
}

export function serviceHealth(service: ServiceRow, now: number): Health {
    const total = service.containers.length;

    const restarts = service.containers.reduce(
        (sum, item) => (restartedRecently(item, now) ? sum + item.restarts : sum),
        0,
    );

    const reason = [
        total ? "" : "No containers",
        service.running < total ? `${service.running}/${total} running` : "",
        service.oomKilled ? `${service.oomKilled} OOM killed` : "",
        service.unhealthy ? `${service.unhealthy} unhealthy` : "",
        restarts ? `Restarted recently · ${plural(restarts, "restart")}` : "",
    ]
        .filter(Boolean)
        .join(" · ");

    if (service.oomKilled || service.unhealthy) return { level: "error", reason };

    return reason
        ? { level: "warning", reason }
        : { level: "ok", reason: `${service.running}/${total} running` };
}
