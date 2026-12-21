import { createQueryClient } from "$lib/api/orpc";
import { dehydrate, type DehydratedState, type QueryClient } from "@tanstack/svelte-query";

const DEFAULT_PREFETCH_BUDGET_MS = 300;

/**
 * Prefetches oRPC queries on the server into a per-request QueryClient and returns the
 * dehydrated cache for `+layout.svelte` to hydrate, avoiding a client-side WebSocket waterfall
 * on hard loads.
 *
 * Bounded by `timeoutMs` so slow live cluster checks (sidecar diagnostics or unreachable cluster
 * domains) never stall the page response; any query still pending when the budget expires is
 * omitted from the dehydrated state and fetched normally on the client.
 */
export async function prefetchQueries(
    tasks: Array<(client: QueryClient) => Promise<void>>,
    timeoutMs = DEFAULT_PREFETCH_BUDGET_MS,
): Promise<DehydratedState> {
    const queryClient = createQueryClient();
    const allSettled = Promise.allSettled(tasks.map((task) => task(queryClient)));

    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        await Promise.race([
            allSettled,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
            }),
        ]);

        return dehydrate(queryClient);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        queryClient.clear();
    }
}
