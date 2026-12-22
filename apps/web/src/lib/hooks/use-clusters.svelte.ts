import { orpc } from "$lib/api/orpc";
import { createQueries, createQuery } from "@tanstack/svelte-query";

/** The organization's clusters with their health, shared by Home and the sidebar's notifications. */
export function useClusters() {
    const query = createQuery(() =>
        orpc.cluster.listClusters.queryOptions({
            input: { limit: 100, includeDiagnostics: false },
            refetchInterval: ({ state }) =>
                state.data?.items.some(
                    ({ setup }) => setup?.status === "queued" || setup?.status === "running",
                )
                    ? 3000
                    : 60_000,
        }),
    );

    // Load health independently: one slow sidecar must not hide the list or delay usage.
    const healthQueries = createQueries(() => ({
        queries: (query.data?.items ?? []).map((cluster) =>
            orpc.cluster.healthz.queryOptions({
                input: { clusterId: cluster.id },
                enabled: !cluster.setup,
                refetchInterval: 60_000,
                staleTime: 30_000,
                retry: false,
            }),
        ),
    }));

    const clusters = $derived(
        (query.data?.items ?? []).map((cluster, index) => ({
            ...cluster,
            diagnostics: healthQueries[index]?.data ?? null,
            diagnosticsPending: healthQueries[index]?.isPending ?? true,
            // The check answers null, not an error, when the cluster itself didn't respond.
            unreachable: healthQueries[index]?.data === null,
        })),
    );

    return {
        query,
        get clusters() {
            return clusters;
        },
    };
}
