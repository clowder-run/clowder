import { client, orpc, queryClient } from "$lib/api/orpc";
import { streamErrorToast, subscribeToStream } from "$lib/deployments/stream";
import { onMount } from "svelte";

/** A deploy sends an event per step, so what they reload waits this long for more of them. */
export const DEPLOYMENT_REFRESH_MS = 1000;

/** Refetches the deployment lists on screen whenever one changes, and ticks `now` for their ages. */
export function useLiveDeployments(onchange?: () => void, hasActive?: () => boolean) {
    let now = $state(Date.now());

    $effect(() => {
        const interval = hasActive && !hasActive() ? 30_000 : 1_000;

        const clock = setInterval(() => {
            now = Date.now();
        }, interval);

        return () => clearInterval(clock);
    });

    onMount(() => {
        let refreshTimer: ReturnType<typeof setTimeout> | undefined;
        let stopped = false;
        const queryKey = orpc.cluster.listAllDeployments.key();
        const toast = streamErrorToast();

        const refresh = () => {
            refreshTimer = undefined;
            onchange?.();

            // Cancel even the initial fetch: it may predate subscription readiness.
            void queryClient.cancelQueries({ queryKey }).then(() => {
                if (!stopped) void queryClient.invalidateQueries({ queryKey });
            });
        };

        const stop = subscribeToStream(
            (signal) => toast.connected(client.cluster.watchDeployments(undefined, { signal })),
            () => {
                toast.clear();
                refreshTimer ??= setTimeout(refresh, DEPLOYMENT_REFRESH_MS);
            },
            toast.show,
        );

        return () => {
            stopped = true;
            clearTimeout(refreshTimer);
            stop();
            toast.clear();
        };
    });

    return {
        get now() {
            return now;
        },
    };
}
