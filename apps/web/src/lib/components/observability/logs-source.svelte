<script lang="ts" module>
    import type { ViewLog } from "$lib/resources/log-stream.svelte";

    /** What one resource contributes to the merged logs page. */
    export type LogSource = {
        logs: ViewLog[];
        /** The services streamed; none means the resource runs nothing yet. */
        serviceIds: string[];
        historyAvailable: boolean;
        pending: boolean;
        fetching: boolean;
        error: string;
        reconnecting: boolean;
        /** Live lines dropped from the front of the capped tail. */
        discarded: number;
        failures: {
            id: string;
            name: string | undefined;
            message?: string;
        }[];
        searchError: string;
        searched: boolean;
        hasMore: boolean;
        loadOlder: () => void;
    };
</script>

<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import {
        decorateLogs,
        LogStream,
    } from "$lib/resources/log-stream.svelte";
    import { selectedLogServices } from "$lib/resources/logs";
    import {
        createInfiniteQuery,
        createQuery,
    } from "@tanstack/svelte-query";
    import type { SvelteMap } from "svelte/reactivity";
    import { untrack } from "svelte";

    // Renders nothing: streams or searches one resource's logs and reports them into `sources`.
    let {
        projectId,
        resourceId,
        range,
        query,
        sources,
    }: {
        projectId: string;
        resourceId: string;
        range: { start: string; end: string } | null;
        /** Debounced search text for stored logs. */
        query: string;
        sources: SvelteMap<string, LogSource>;
    } = $props();

    const servicesQuery = createQuery(() =>
        orpc.resources.listLogServices.queryOptions({
            input: { projectId, resourceId },
            retry: false,
        }),
    );

    const services = $derived(servicesQuery.data?.services ?? []);

    // A resource's logs are all of its services; the source column tells them apart.
    const selectedIds = $derived(
        selectedLogServices(services, null).map(
            (service) => service.id,
        ),
    );

    const stream = new LogStream(
        () => projectId,
        () => resourceId,
        () => null,
        () => selectedIds,
        () => false,
        () => !range,
    );

    const history = createInfiniteQuery(() =>
        orpc.resources.searchLogs.infiniteOptions({
            input: (cursor: string | undefined) => ({
                projectId,
                resourceId,
                serviceIds: selectedIds,
                start: range?.start ?? "",
                end: range?.end ?? "",
                query,
                cursor,
            }),
            initialPageParam: undefined,
            getNextPageParam: (page) => page.nextCursor ?? undefined,
            enabled: range !== null && selectedIds.length > 0,
            retry: false,
        }),
    );

    // Search pages come newest first; the viewer reads oldest to newest like the live tail.
    const historyLogs = $derived(
        decorateLogs(
            (history.data?.pages ?? []).flatMap((page) => page.logs),
            resourceId,
        ).sort((a, b) => a.time - b.time),
    );

    $effect(() => {
        sources.set(resourceId, {
            logs: range ? historyLogs : stream.logs,
            serviceIds: selectedIds,
            historyAvailable:
                servicesQuery.data?.historyAvailable ?? false,
            pending:
                servicesQuery.isPending ||
                (range !== null &&
                    history.isPending &&
                    selectedIds.length > 0),
            fetching: history.isFetching,
            error: servicesQuery.error?.message ?? stream.error,
            reconnecting: stream.reconnecting,
            discarded: stream.discarded,
            failures: stream.failures.map((failure) => ({
                ...failure,
                name: services.find(
                    (service) => service.id === failure.id,
                )?.name,
            })),
            searchError: range ? (history.error?.message ?? "") : "",
            searched: history.isSuccess,
            hasMore: range !== null && history.hasNextPage,
            loadOlder: () => {
                if (!history.isFetchingNextPage)
                    void history.fetchNextPage();
            },
        });
    });

    $effect(() => {
        const id = untrack(() => resourceId);

        return () => sources.delete(id);
    });
</script>
