import { histogramQuantile, type MetricPoint, type MetricSeries } from "@clowder/api/observability";
import { rateTotal, sumPoints } from "$lib/observability";

/** Which service each ingress hostname belongs to. */
export function hostOwners(routes: { serviceId: string; hosts: string[] }[]) {
    return new Map(
        routes.flatMap((route) =>
            route.hosts.map((host): [string, string] => [host, route.serviceId]),
        ),
    );
}

/** Host series grouped by the service that owns their host; hosts nobody owns are left out. */
export function byService(series: MetricSeries[], owners: Map<string, string>) {
    const grouped = new Map<string, MetricSeries[]>();

    for (const item of series) {
        const owner = owners.get(item.host ?? "");

        if (owner === undefined) continue;
        const list = grouped.get(owner);

        if (list) list.push(item);
        else grouped.set(owner, [item]);
    }

    return grouped;
}

/** Host series summed into one series per service. */
export function perService(series: MetricSeries[], owners: Map<string, string>) {
    return new Map(
        [...byService(series, owners)].map(([serviceId, list]) => [
            serviceId,
            sumPoints(list.map((item) => item.points)),
        ]),
    );
}

/** Host series summed per status class ("2xx"). */
export function perStatus(series: MetricSeries[]) {
    const grouped = new Map<string, MetricPoint[][]>();

    for (const item of series) {
        const status = item.statusClass ?? "";
        grouped.set(status, [...(grouped.get(status) ?? []), item.points]);
    }

    return new Map([...grouped].map(([status, points]) => [status, sumPoints(points)]));
}

function bound(le: string | undefined) {
    return le === "+Inf" ? Infinity : Number(le);
}

/**
 * Latency quantiles over time from `le` bucket rates, summed across the given hosts before each
 * quantile is taken, as Prometheus' histogram_quantile(sum by (le) …) would. The buckets are summed
 * once for all of `quantiles`, one series each.
 */
export function quantilePoints(buckets: MetricSeries[], quantiles: number[]): MetricPoint[][] {
    const byBound = new Map<number, MetricPoint[][]>();

    for (const item of buckets) {
        const key = bound(item.le);
        byBound.set(key, [...(byBound.get(key) ?? []), item.points]);
    }

    const sums = [...byBound].map(([le, points]): [number, Map<number, number | null>] => [
        le,
        new Map(sumPoints(points).map((point) => [point.time, point.value])),
    ]);

    const times = [...new Set(sums.flatMap(([, values]) => [...values.keys()]))].sort(
        (a, b) => a - b,
    );

    const counts = times.map((time) =>
        sums.flatMap(([le, values]): [number, number][] => {
            const count = values.get(time) ?? null;

            return count === null ? [] : [[le, count]];
        }),
    );

    return quantiles.map((quantile) =>
        times.map((time, index) => ({
            time,
            value: histogramQuantile(quantile, counts[index] ?? []),
        })),
    );
}

/** A latency quantile over the range from `start`: each bucket's rateTotal summed before the quantile. */
export function rangeQuantile(
    buckets: MetricSeries[],
    quantile: number,
    start: number,
    step: number,
) {
    const totals = new Map<number, number>();

    for (const item of buckets) {
        const key = bound(item.le);
        totals.set(key, (totals.get(key) ?? 0) + (rateTotal(item.points, start, step) ?? 0));
    }

    return histogramQuantile(quantile, [...totals]);
}
