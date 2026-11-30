import type { MachineMetricName } from "@clowder/api/observability";
import { metric, rateTotal, type MachineData } from "$lib/observability";

/** Require every visible machine to report; never present a partial total as complete. */
export function counterTotal(machines: MachineData[], name: MachineMetricName) {
    let total = 0;

    if (!machines.length) return null;

    for (const machine of machines) {
        const value = rateTotal(
            metric(machine.cluster, name, machine.id),
            machine.cluster.start,
            machine.cluster.step,
        );

        if (value === null) return null;
        total += value;
    }

    return total;
}

export function counterPercent(numerator: number | null, denominator: number | null) {
    return numerator !== null && denominator !== null && denominator > 0
        ? (100 * numerator) / denominator
        : null;
}

export function counterCount(value: number | null) {
    return value === null ? "—" : value.toLocaleString(undefined, { maximumFractionDigits: 0 });
}
