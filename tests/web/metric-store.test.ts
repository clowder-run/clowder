import { expect, it } from "vite-plus/test";
import { rateTotal } from "../../apps/web/src/lib/observability";
import {
    byService,
    hostOwners,
    perService,
    quantilePoints,
    rangeQuantile,
} from "../../apps/web/src/lib/observability/http";
import {
    mergeWindow,
    type StoredSeries,
} from "../../apps/web/src/lib/observability/metric-store.svelte";
import type { PackedMetricSeries } from "../../packages/api/src/observability";

const packed = (labels: Partial<PackedMetricSeries>, start: number, values: (number | null)[]) => ({
    machineId: "m1",
    serviceId: "",
    container: "",
    step: 15,
    ...labels,
    start,
    values,
});

it("folds a fetched tail into the stored window, pruning what fell out of it", () => {
    const first = mergeWindow([], "w", 0, [packed({}, 0, [1, 2, 3])], true);
    expect(first.upserts[0]?.points.map((point) => point.value)).toEqual([1, 2, 3]);

    const stored = first.upserts.map((row): StoredSeries => row);
    const gone = { ...stored[0]!, key: "w|gone", machineId: "m2" };

    // The window moved on by a step: 0s falls out, 30s is fetched again and replaced, 45s is new.
    const tail = mergeWindow([...stored, gone], "w", 15, [packed({}, 30, [30, 4])], false);

    expect(tail.upserts).toHaveLength(2);
    expect(tail.upserts[0]?.points).toEqual([
        { time: 15_000, value: 2 },
        { time: 30_000, value: 30 },
        { time: 45_000, value: 4 },
    ]);
    // A series without new samples keeps the ones still in the window.
    expect(tail.upserts[1]?.points.map((point) => point.time)).toEqual([15_000, 30_000]);
    expect(tail.deletes).toEqual([]);

    // Once nothing of it is left in the window, or a full fetch leaves it out, it is deleted.
    expect(mergeWindow([gone], "w", 60, [], false).deletes).toEqual(["w|gone"]);
    expect(mergeWindow([gone], "w", 0, [], true).deletes).toEqual(["w|gone"]);
});

it("sums raw host series per service and takes quantiles over all of a service's hosts", () => {
    const owners = hostOwners([
        { serviceId: "web", hosts: ["a.example.com", "b.example.com"] },
        { serviceId: "api", hosts: ["api.example.com"] },
    ]);

    const host = (name: string, le: string, value: number) => ({
        machineId: "",
        serviceId: "",
        container: "",
        host: name,
        le,
        points: [{ time: 0, value }],
    });

    const buckets = [
        host("a.example.com", "0.1", 10),
        host("a.example.com", "1", 10),
        host("a.example.com", "+Inf", 10),
        host("b.example.com", "0.1", 0),
        host("b.example.com", "1", 10),
        host("b.example.com", "+Inf", 10),
        host("other.example.com", "+Inf", 100),
    ];

    const web = byService(buckets, owners).get("web") ?? [];
    expect(web).toHaveLength(6);
    expect(perService(web, owners).get("web")).toEqual([{ time: 0, value: 50 }]);
    // 10 of 20 requests under 0.1s, the rest under 1s: the 75th percentile sits halfway up.
    expect(quantilePoints(web, [0.75])[0]?.[0]?.value).toBeCloseTo(0.55);
    expect(rangeQuantile(web, 0.75, 15)).toBeCloseTo(0.55);
    expect(
        rateTotal(
            [
                { time: 0, value: 2 },
                { time: 15, value: null },
            ],
            15,
        ),
    ).toBe(30);
    expect(rateTotal([{ time: 0, value: null }], 15)).toBeNull();
});
