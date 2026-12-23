import { expect, it } from "vite-plus/test";
import { onSharedGrid, rateTotal, sumPoints } from "../../apps/web/src/lib/observability";
import {
    byService,
    hostOwners,
    perService,
    quantilePoints,
    rangeQuantile,
} from "../../apps/web/src/lib/observability/http";
import {
    extendsWindow,
    mergeWindow,
    sliceWindow,
    type StoredSeries,
} from "../../apps/web/src/lib/observability/metric-store.svelte";
import { metricWindow, type PackedMetricSeries } from "../../packages/api/src/observability";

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

it("slices a zoomed range out of a stored window that covers it", () => {
    const source = { window: "1h", start: 0, end: 3610, step: 30, status: "ok" as const };
    const values = Array.from({ length: 121 }, (_, index) => index);

    const { upserts } = mergeWindow(
        [],
        "1h",
        0,
        [
            { ...packed({ step: 30 }, 0, values), latest: [3610, 121] },
            packed({ machineId: "m2", step: 30 }, 0, [1]),
        ],
        true,
    );

    const slice = (from: number, to: number) => sliceWindow("zoom", { from, to }, source, upserts);

    const middle = slice(610, 910);
    expect(middle?.state).toEqual({ ...source, window: "zoom", start: 600, end: 900 });
    // A series without samples in the range is left out.
    expect(middle?.rows).toHaveLength(1);
    expect(middle?.rows[0]?.window).toBe("zoom");
    expect(middle?.rows[0]?.points.map((point) => point.value)).toEqual([
        20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
    ]);
    // The newest scrape, past the grid, stays when the range reaches it.
    expect(slice(3300, 3610)?.state.end).toBe(3610);
    expect(slice(3300, 3610)?.rows[0]?.points.at(-1)?.value).toBe(121);

    // Reaching outside the stored window, or holding under 8 samples, needs a fetch.
    expect(slice(-30, 900)).toBeNull();
    expect(slice(600, 3611)).toBeNull();
    expect(slice(600, 809)).toBeNull();
    expect(slice(600, 810)).not.toBeNull();
});

it("refetches a zoomed range whole when the server's window starts before its copy", () => {
    const source = { window: "1h", start: 0, end: 3600, step: 30, status: "ok" as const };
    const values = Array.from({ length: 121 }, () => 1);
    const stored = mergeWindow([], "1h", 0, [packed({ step: 30 }, 0, values)], true).upserts;

    const refreshed = (from: number, to: number) => {
        const slice = sliceWindow("zoom", { from, to }, source, stored);

        return extendsWindow(slice?.state, metricWindow({ from, to }, 30, 120, 3600));
    };

    // 610 to 925 spans 11 steps, which the server counts back from 900 to 570, not 600.
    expect(refreshed(610, 925)).toBe(false);
    expect(refreshed(600, 900)).toBe(true);
    // A live window only moves forward; one at another step can't be extended.
    expect(extendsWindow(source, { start: 30, step: 30 })).toBe(true);
    expect(extendsWindow(source, { start: 30, step: 15 })).toBe(false);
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
    expect(rangeQuantile(web, 0.75, -15, 15)).toBeCloseTo(0.55);
});

it("totals a rate over the time each sample covers inside the range", () => {
    const steady = [0, 30_000, 60_000].map((time) => ({ time, value: 1 }));

    // A minute at 1/s is 60, not 90: the sample at the range start covers the step before it.
    expect(rateTotal(steady, 0, 30)).toBe(60);
    // The newest scrape trails the grid by 10s and only adds those.
    expect(rateTotal([...steady, { time: 70_000, value: 1 }], 0, 30)).toBe(70);
    expect(rateTotal([...steady, { time: 90_000, value: null }], 0, 30)).toBe(60);
    expect(rateTotal([{ time: 0, value: null }], 0, 15)).toBeNull();
});

it("adds clusters scraped at different intervals on one grid", () => {
    const fast = [0, 15_000, 30_000, 45_000].map((time) => ({ time, value: 1 }));
    const slow = [0, 30_000].map((time) => ({ time, value: 2 }));

    // The 30s cluster still counts between its own samples, but not once it is a step old.
    expect(sumPoints(onSharedGrid([fast, slow], [15, 30])).map((point) => point.value)).toEqual([
        3, 3, 3, 3,
    ]);
    expect(onSharedGrid([fast, [{ time: 0, value: 2 }]], [15, 30])[1]).toEqual([
        { time: 0, value: 2 },
        { time: 15_000, value: 2 },
    ]);
});
