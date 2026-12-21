<script lang="ts">
    import { browser } from "$app/environment";
    import { orpc } from "$lib/api/orpc";
    import LogEmptyState from "$lib/components/projects/log-empty-state.svelte";
    import LogNotices from "$lib/components/projects/log-notices.svelte";
    import ClusterIcon from "$lib/components/clusters/cluster-icon.svelte";
    import LogViewer from "$lib/components/shared/log-viewer.svelte";
    import { Button } from "$lib/components/ui/button";
    import {
        Empty,
        EmptyContent,
        EmptyDescription,
        EmptyHeader,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import {
        Frame,
        FrameHeader,
        FramePanel,
    } from "$lib/components/ui/frame";
    import { Input } from "$lib/components/ui/input";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
    } from "$lib/components/ui/select";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { Switch } from "$lib/components/ui/switch";
    import { logDateTime } from "$lib/format";
    import {
        COMPOSE_PREFIX,
        isHealthCheck,
        logBucketRange,
        logSelection,
        rangeDurationMs,
        type LogBucket,
    } from "$lib/resources/logs";
    import Cube from "phosphor-svelte/lib/CubeIcon";
    import FolderOpen from "phosphor-svelte/lib/FolderOpenIcon";
    import Search from "phosphor-svelte/lib/MagnifyingGlassIcon";
    import X from "phosphor-svelte/lib/XIcon";
    import {
        createQueries,
        createQuery,
    } from "@tanstack/svelte-query";
    import {
        parseAsArrayOf,
        parseAsBoolean,
        parseAsString,
        useQueryStates,
    } from "nuqs-svelte";
    import { untrack } from "svelte";
    import { SvelteMap } from "svelte/reactivity";
    import LogsSource, { type LogSource } from "./logs-source.svelte";
    import LogsScopePicker from "./logs-scope-picker.svelte";

    // shortcut: one live stream per resource, so the selection is capped; a cluster-wide log query lifts this.
    const MAX_RESOURCES = 10;

    const view = useQueryStates(
        {
            // Shared with the other observability pages, so the scope survives switching tabs.
            clusters: parseAsArrayOf(parseAsString),
            projects: parseAsArrayOf(parseAsString),
            resources: parseAsArrayOf(parseAsString),
            logQuery: parseAsString.withDefault(""),
            logWrap: parseAsBoolean.withDefault(false),
            logFollowing: parseAsBoolean.withDefault(true),
            logHideHealth: parseAsBoolean.withDefault(false),
            // Pushed so Back zooms out again after selecting a bar.
            logStart: parseAsString.withOptions({ history: "push" }),
            logEnd: parseAsString.withOptions({ history: "push" }),
        },
        { shallow: true, scroll: false, history: "replace" },
    );

    const clusterList = createQuery(() =>
        orpc.cluster.listClusters.queryOptions({
            input: {
                limit: 100,
                includeDiagnostics: false,
                includeSettingUp: false,
            },
            enabled: browser,
        }),
    );

    const projectList = createQuery(() =>
        orpc.projects.listProjects.queryOptions({ enabled: browser }),
    );

    const clusters = $derived(clusterList.data?.items ?? []);

    // Open on a cluster that has projects.
    const clusterIds = $derived(
        logSelection(
            view.clusters.current,
            clusters,
            (
                clusters.find(
                    (cluster) => cluster.projectCount > 0,
                ) ?? clusters[0]
            )?.id,
        ),
    );

    const projects = $derived(
        (projectList.data ?? []).filter((project) =>
            clusterIds.includes(project.clusterId),
        ),
    );

    const projectIds = $derived(
        logSelection(
            view.projects.current,
            projects,
            projects[0]?.id,
        ),
    );

    const resourceLists = createQueries(() => ({
        queries: projectIds.map((projectId) =>
            orpc.resources.listResources.queryOptions({
                input: { projectId },
                enabled: browser,
            }),
        ),
    }));

    // Buckets hold files, not containers, so they have no logs.
    const resources = $derived(
        resourceLists
            .flatMap((query) => query.data ?? [])
            .filter((resource) => resource.type !== "bucket"),
    );

    // With several projects chosen, name the project so equal resource names stay apart.
    const resourceOptions = $derived(
        resources.map((resource) => ({
            id: resource.id,
            name:
                projectIds.length > 1
                    ? `${projects.find((project) => project.id === resource.projectId)?.name} / ${resource.name}`
                    : resource.name,
        })),
    );

    const resourceIds = $derived(
        logSelection(
            view.resources.current,
            resources,
            resources[0]?.id,
        ).slice(0, MAX_RESOURCES),
    );

    // nuqs recomputes every key on any URL write, so derive the strings first: `range` then
    // stays the same object unless the window changes. A fresh object each write re-ran the
    // effect below, which writes the URL again, and froze the tab in a loop.
    const logStart = $derived(view.logStart.current);

    const logEnd = $derived(view.logEnd.current);

    const range = $derived(
        logStart && logEnd ? { start: logStart, end: logEnd } : null,
    );

    // Stored logs are searched on the server, so wait for a pause in typing before asking again.
    let searchText = $state(untrack(() => view.logQuery.current));

    $effect(() => {
        const value = view.logQuery.current;
        const timer = setTimeout(() => (searchText = value), 300);

        return () => clearTimeout(timer);
    });

    // Each selected resource reports its logs here through a LogsSource.
    const sources = new SvelteMap<string, LogSource>();

    const active = $derived(
        resourceIds.flatMap((id) => sources.get(id) ?? []),
    );

    const logs = $derived(
        active.length === 1
            ? active[0]!.logs
            : active
                  .flatMap((source) => source.logs)
                  .sort((a, b) => a.time - b.time),
    );

    const query = $derived(view.logQuery.current.toLowerCase());

    const visibleLogs = $derived(
        logs.filter(
            (log) =>
                (!query ||
                    log.message.toLowerCase().includes(query)) &&
                !(
                    view.logHideHealth.current &&
                    isHealthCheck(log.message)
                ),
        ),
    );

    const historyAvailable = $derived(
        active.length > 0 &&
            active.every((source) => source.historyAvailable),
    );

    // Older pages are still on the server, so the loaded lines are only the newest part of the window.
    const partial = $derived(active.some((source) => source.hasMore));

    // Every resource has loaded everything after this, so bars before it would undercount.
    const completeSince = $derived(
        Math.max(
            ...active.flatMap((source) =>
                source.hasMore && source.logs[0]
                    ? [source.logs[0].time]
                    : [],
            ),
        ),
    );

    const ranges = [
        { value: "15m", label: "Last 15 minutes" },
        { value: "1h", label: "Last hour" },
        { value: "24h", label: "Last 24 hours" },
    ];

    const live = { logStart: null, logEnd: null, logFollowing: true };

    function chooseRange(value: string) {
        const end = Date.now();

        view.set({
            logStart: new Date(
                end - rangeDurationMs(value),
            ).toISOString(),
            logEnd: new Date(end).toISOString(),
        });
    }

    // Live: a bar filters the loaded tail. Stored: a bar narrows the search window and refetches,
    // so each click zooms 24x into that slice of time.
    let bucket = $state<LogBucket | null>(null);

    // Every new window clears the live time filter and starts at its newest line.
    $effect(() => {
        void range;
        untrack(() => {
            bucket = null;
            view.logFollowing.current = true;
        });
    });

    function selectBucket(next: LogBucket | null) {
        if (!range) {
            bucket = next;

            return;
        }

        if (!next) return;

        const zoomed = logBucketRange(next);

        view.set({ logStart: zoomed.start, logEnd: zoomed.end });
    }

    const loadError = $derived(
        clusterList.error ??
            projectList.error ??
            resourceLists.find((list) => list.error)?.error,
    );

    const loading = $derived(
        clusterList.isPending ||
            projectList.isPending ||
            resourceLists.some((list) => list.isPending) ||
            (!logs.length &&
                (active.length < resourceIds.length ||
                    active.some((source) => source.pending))),
    );

    function retry() {
        for (const list of [
            clusterList,
            projectList,
            ...resourceLists,
        ])
            if (list.isError) void list.refetch();
    }

    // Uneven sample messages, so the loading rows look like log output rather than one repeated bar.
    const skeletonLines = Array.from({ length: 48 }, (_, index) =>
        "loading log line ".repeat(2 + ((index * 7) % 6)),
    );

    const shortName = (name: string) =>
        name.replace(COMPOSE_PREFIX, "");

    // Several resources can run a service of the same name, so merged lines say whose it is.
    const logResources = $derived(
        new Map(
            resourceIds.length > 1
                ? resourceIds.flatMap((id) => {
                      const name = resourceOptions.find(
                          (option) => option.id === id,
                      )?.name;

                      return (sources.get(id)?.logs ?? []).map(
                          (log) => [log, name] as const,
                      );
                  })
                : [],
        ),
    );

    function sourceName(log: (typeof logs)[number]) {
        const service = shortName(log.container ?? log.serviceName);

        const resource = logResources.get(log);

        return resource ? `${resource} / ${service}` : service;
    }
</script>

<svelte:head>
    <title>Logs · Observability · Clowder</title>
</svelte:head>

{#snippet clusterIcon(id: string)}
    {@const cluster = clusters.find((item) => item.id === id)}
    {#if cluster}
        <ClusterIcon
            kind={cluster.kind}
            distribution={cluster.distribution}
            class="size-4"
        />
    {/if}
{/snippet}

{#snippet projectIcon(_id: string)}
    <FolderOpen class="size-4 shrink-0" aria-hidden="true" />
{/snippet}

{#snippet resourceIcon(id: string)}
    {@const resource = resources.find((item) => item.id === id)}
    {#if resource?.icon}
        <img
            src={resource.icon}
            alt=""
            aria-hidden="true"
            class="size-4 shrink-0 object-contain"
        />
    {:else}
        <Cube class="size-4 shrink-0" aria-hidden="true" />
    {/if}
{/snippet}

{#each resourceIds as id (id)}
    {@const resource = resources.find((item) => item.id === id)}
    {#if resource}
        <LogsSource
            projectId={resource.projectId}
            resourceId={id}
            {range}
            query={searchText}
            {sources}
        />
    {/if}
{/each}

<div
    class="flex h-[calc(100dvh-7rem)] min-h-120 w-full min-w-0 flex-col pt-4 sm:pt-6 xl:h-auto xl:min-h-0 xl:flex-1"
>
    <Frame class="min-h-0 min-w-0 flex-1 overflow-hidden lg:flex-row">
        <!-- A row of fields on small screens, a filter column beside the logs from lg. -->
        <FrameHeader
            class="grid shrink-0 grid-cols-1 gap-3 px-3 py-3 sm:grid-cols-3 lg:flex lg:w-72 lg:overflow-x-hidden lg:overflow-y-auto lg:py-4"
        >
            <LogsScopePicker
                label="Cluster"
                options={clusters}
                value={clusterIds}
                onchange={(ids) => view.set({ clusters: ids })}
                icon={clusterIcon}
            />
            <LogsScopePicker
                label="Project"
                options={projects}
                value={projectIds}
                onchange={(ids) => view.set({ projects: ids })}
                icon={projectIcon}
            />
            <LogsScopePicker
                label="Resource"
                options={resourceOptions}
                value={resourceIds}
                onchange={(ids) => view.set({ resources: ids })}
                icon={resourceIcon}
                max={MAX_RESOURCES}
            />
            <div class="col-span-full hidden border-t lg:block"></div>
            <div class="grid min-w-0 gap-1.5">
                <span
                    class="px-0.5 text-xs font-medium text-muted-foreground"
                >
                    Search
                </span>
                <div class="relative">
                    <Search
                        class="pointer-events-none absolute top-1/2 left-3 z-10 size-4 -translate-y-1/2 text-muted-foreground"
                        aria-hidden="true"
                    />
                    <Input
                        type="search"
                        size="sm"
                        class="[&_input]:pl-9"
                        aria-label="Filter logs"
                        placeholder="Filter logs"
                        bind:value={
                            () => view.logQuery.current,
                            (value) => (view.logQuery.current = value)
                        }
                    />
                </div>
            </div>
            {#if range || historyAvailable}
                <div class="grid min-w-0 gap-1.5">
                    <span
                        class="px-0.5 text-xs font-medium text-muted-foreground"
                    >
                        Time
                    </span>
                    {#if range}
                        <Button
                            variant="outline"
                            size="sm"
                            class="h-auto w-full min-w-0 justify-between py-1.5 text-left"
                            aria-label="Back to live logs"
                            title="Back to live logs"
                            onclick={() => view.set(live)}
                        >
                            <span
                                class="grid min-w-0 text-xs leading-4"
                            >
                                <span class="truncate">
                                    {logDateTime(range.start)}
                                </span>
                                <span
                                    class="truncate text-muted-foreground"
                                >
                                    to {logDateTime(range.end)}
                                </span>
                            </span>
                            <X class="size-4" aria-hidden="true" />
                        </Button>
                    {:else}
                        <Select
                            items={ranges}
                            bind:value={() => "", chooseRange}
                        >
                            <SelectTrigger
                                size="sm"
                                aria-label="Search stored logs"
                            >
                                Live
                            </SelectTrigger>
                            <SelectContent>
                                {#each ranges as option (option.value)}
                                    <SelectItem
                                        value={option.value}
                                        label={option.label}
                                    />
                                {/each}
                            </SelectContent>
                        </Select>
                    {/if}
                </div>
            {/if}
            <label
                class="col-span-full flex cursor-pointer items-center justify-between gap-3 px-0.5 text-sm lg:mt-auto"
            >
                Hide health checks
                <Switch
                    bind:checked={
                        () => view.logHideHealth.current,
                        (value) =>
                            (view.logHideHealth.current = value)
                    }
                />
            </label>
        </FrameHeader>
        <FramePanel
            class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-0"
        >
            {#if loadError}
                <Empty class="h-full">
                    <EmptyHeader>
                        <EmptyTitle>Could not load logs</EmptyTitle>
                        <EmptyDescription>
                            {loadError.message}
                        </EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent>
                        <Button
                            variant="outline"
                            size="sm"
                            onclick={retry}
                        >
                            Try again
                        </Button>
                    </EmptyContent>
                </Empty>
            {:else if loading}
                <!-- Sample text in the shape of the loaded view, so skullet draws the bars and rows it replaces. -->
                <Skeleton loading fill label="Loading logs">
                    <div class="shrink-0 border-b px-3 py-2 sm:px-4">
                        <p class="text-xs">
                            Errors Warnings Success Info
                        </p>
                        <div
                            skullet-block
                            class="mt-2 h-16 sm:h-20"
                        ></div>
                    </div>
                    <p class="shrink-0 border-b px-3 py-1.5 text-xs">
                        Loading lines
                    </p>
                    <div
                        class="min-h-0 flex-1 overflow-hidden px-3 py-1.5 font-mono text-xs leading-[18px]"
                    >
                        {#each skeletonLines as line, index (index)}
                            <div class="flex gap-2 py-px">
                                <span class="shrink-0">
                                    00:00:00.000
                                </span>
                                <span class="shrink-0">INFO</span>
                                <span
                                    class="hidden shrink-0 md:inline"
                                >
                                    service-name
                                </span>
                                <span class="truncate">{line}</span>
                            </div>
                        {/each}
                    </div>
                </Skeleton>
            {:else if !resourceIds.length}
                <Empty class="h-full">
                    <EmptyHeader>
                        <EmptyTitle>Choose a resource</EmptyTitle>
                        <EmptyDescription>
                            Pick one or more resources to read their
                            logs.
                        </EmptyDescription>
                    </EmptyHeader>
                </Empty>
            {:else}
                <LogViewer
                    logs={visibleLogs}
                    label="Resource logs"
                    start={range
                        ? partial
                            ? completeSince
                            : Date.parse(range.start)
                        : undefined}
                    end={range ? Date.parse(range.end) : undefined}
                    note={partial
                        ? "Newest lines only; load older for the rest."
                        : ""}
                    pending={active.some((source) => source.fetching)}
                    highlight={view.logQuery.current}
                    source={sourceName}
                    bind:bucket={() => bucket, selectBucket}
                    bind:wrap={
                        () => view.logWrap.current,
                        (value) => (view.logWrap.current = value)
                    }
                    bind:following={
                        () => view.logFollowing.current,
                        (value) => (view.logFollowing.current = value)
                    }
                >
                    <LogNotices
                        live={!range}
                        streamError={active.find(
                            (source) => source.error,
                        )?.error ?? ""}
                        reconnecting={active.some(
                            (source) => source.reconnecting,
                        )}
                        discarded={active.reduce(
                            (sum, source) => sum + source.discarded,
                            0,
                        )}
                        failures={active.flatMap(
                            (source) => source.failures,
                        )}
                        searchError={active.find(
                            (source) => source.searchError,
                        )?.searchError ?? ""}
                    />

                    {#snippet details(log)}
                        {#each [["Machine", log.machine], ["Container", log.container], ["Stream", log.stream]] as [term, value] (term)}
                            {#if value}
                                <div>
                                    <dt
                                        class="inline text-muted-foreground"
                                    >
                                        {term}
                                    </dt>
                                    <dd
                                        class="inline font-mono wrap-anywhere"
                                    >
                                        {value}
                                    </dd>
                                </div>
                            {/if}
                        {/each}
                    {/snippet}

                    {#snippet actions()}
                        {#if partial}
                            <Button
                                variant="outline"
                                size="xs"
                                onclick={() => {
                                    for (const source of active)
                                        if (source.hasMore)
                                            source.loadOlder();
                                }}
                            >
                                Load older
                            </Button>
                        {/if}
                    {/snippet}

                    {#snippet empty()}
                        <LogEmptyState
                            hasServices={active.some(
                                (source) =>
                                    source.serviceIds.length > 0,
                            )}
                            mode={range ? "search" : "live"}
                            searched={active.every(
                                (source) => source.searched,
                            )}
                            pending={active.some(
                                (source) => source.fetching,
                            )}
                        />
                    {/snippet}
                </LogViewer>
            {/if}
        </FramePanel>
    </Frame>
</div>
