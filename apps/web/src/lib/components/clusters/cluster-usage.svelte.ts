import { browser } from "$app/environment";
import { orpc } from "$lib/api/orpc";
import {
    assembleCluster,
    machineList,
    machinesUsage,
    serviceRows,
    type ClusterData,
} from "$lib/observability";
import { metricQueryOptions, useMetricSeries } from "$lib/observability/metric-store.svelte";
import type { MachineMetricName } from "@clowder/api/observability";
import { createQueries, createQuery } from "@tanstack/svelte-query";

const metricNames = [
    "cpu",
    "cores",
    "memory",
    "memoryTotal",
    "disk",
    "diskTotal",
    "serviceMemory",
] as const satisfies readonly MachineMetricName[];

/** What a cluster's machines use now and what runs on them, from the metrics Observability charts. */
export function useClusterUsage(
    cluster: () => {
        id: string;
        name: string;
        machines: ClusterData["machines"];
        monitored: boolean;
    },
) {
    const options = $derived({
        enabled: browser && cluster().monitored,
        refetchInterval: 60_000,
        staleTime: 30_000,
        retry: false,
    });

    const services = createQuery(() =>
        orpc.cluster.getObservabilityServices.queryOptions({
            input: { clusterId: cluster().id },
            ...options,
        }),
    );

    const metrics = createQueries(() => ({
        queries: metricNames.map((name) => ({
            // Only the newest sample shows, so a sparkline's few points are plenty.
            ...metricQueryOptions({ clusterId: cluster().id, name, range: "1h", points: 24 }),
            ...options,
        })),
    }));

    const stored = useMetricSeries(() =>
        metrics.flatMap(({ data }) => (data ? [data.window] : [])),
    );

    const data = $derived(
        assembleCluster(
            cluster(),
            { data: cluster().machines, error: null, isPending: false },
            services,
            metrics.map(({ data, error, isPending }) => ({
                data: data && { ...data, series: stored.current.get(data.window) ?? [] },
                error,
                isPending,
            })),
            metricNames,
        ),
    );

    const machines = $derived(
        new Map(machineList([data]).map((machine) => [machine.id, machinesUsage([machine])])),
    );

    const rows = $derived(serviceRows([data]));

    return {
        /** By machine ID. A machine without current samples has nulls. */
        get machines() {
            return machines;
        },
        get services() {
            return rows;
        },
        get pending() {
            return cluster().monitored && metrics.some(({ isPending }) => isPending);
        },
        get servicesPending() {
            return cluster().monitored && services.isPending;
        },
        /** Monitoring runs, but nothing it stored can be read. */
        get unreachable() {
            return data.reason === "unreachable";
        },
    };
}
