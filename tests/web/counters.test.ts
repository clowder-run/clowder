import type { MetricPoint } from "../../packages/api/src/observability";
import { expect, it } from "vite-plus/test";
import type { MachineData } from "../../apps/web/src/lib/observability";
import {
    counterCount,
    counterPercent,
    counterTotal,
} from "../../apps/web/src/lib/observability/counters";

function machine(id: string, points: MetricPoint[]): MachineData {
    return {
        key: id,
        id,
        name: id,
        color: "var(--chart-1)",
        cluster: {
            id: "cluster",
            name: "Cluster",
            available: true,
            start: 0,
            end: 120,
            step: 60,
            machines: [{ id, name: id, state: "Up" }],
            services: [],
            metrics: { dnsQueries: [{ machineId: id, serviceId: "", container: "", points }] },
            unavailable: [],
        },
    };
}

it("totals every machine's rate over the range, each sample over the step before it", () => {
    const machines = [
        machine("a", [
            { time: 0, value: 1 },
            { time: 60_000, value: 10 },
        ]),
        machine("b", [{ time: 60_000, value: 5 }]),
    ];

    // The sample at the range start covers the step before it, outside the range.
    expect(counterTotal(machines, "dnsQueries")).toBe(900);
});

it("never presents a partial total when a machine has not reported", () => {
    const machines = [
        machine("a", [{ time: 60, value: 10 }]),
        machine("b", [
            { time: 0, value: null },
            { time: 60, value: null },
        ]),
    ];

    const silent = [machine("a", []), machine("b", [{ time: 60, value: 1 }])];

    expect(counterTotal(machines, "dnsQueries")).toBeNull();
    expect(counterTotal(silent, "dnsQueries")).toBeNull();
    expect(counterTotal([], "dnsQueries")).toBeNull();
});

it("only computes a percentage over a known, non-zero denominator", () => {
    expect(counterPercent(5, 20)).toBe(25);
    expect(counterPercent(0, 0)).toBeNull();
    expect(counterPercent(null, 20)).toBeNull();
    expect(counterPercent(5, null)).toBeNull();
});

it("shows a dash instead of zero for unknown counts", () => {
    expect(counterCount(null)).toBe("—");
    expect(counterCount(0)).toBe("0");
});
