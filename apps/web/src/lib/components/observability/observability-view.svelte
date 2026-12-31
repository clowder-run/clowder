<script lang="ts">
    import { syncMetricCharts } from "$lib/components/observability/chart-sync";
    import { browser } from "$app/environment";
    import { Lazy } from "$lib/lazy.svelte";
    import LazyError from "$lib/components/shared/lazy-error.svelte";
    import RangeControls from "$lib/components/observability/range-controls.svelte";
    import { useObservabilityRange } from "$lib/components/observability/range";
    import type { ServiceChart } from "$lib/components/observability/services-view.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertDescription,
        AlertTitle,
    } from "$lib/components/ui/alert";
    import { buttonVariants } from "$lib/components/ui/button/button-variants";
    import { Checkbox } from "$lib/components/ui/checkbox";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import {
        Popover,
        PopoverContent,
        PopoverTrigger,
    } from "$lib/components/ui/popover";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import ChartSkeleton from "./chart-skeleton.svelte";
    import {
        ToggleGroup,
        ToggleGroupItem,
    } from "$lib/components/ui/toggle-group";
    import {
        assembleCluster,
        containerLabel,
        machineList,
        rankCpu,
        rankMemory,
        rankTraffic,
        serviceRows,
        serviceSeries,
        topServices,
        type ClusterData,
    } from "$lib/observability";
    import {
        metricQueryOptions,
        useMetricSeries,
        type MetricRequest,
    } from "$lib/observability/metric-store.svelte";
    import { orpc } from "$lib/api/orpc";
    import {
        observabilityMetrics,
        observabilityViews,
        type ObservabilityView,
    } from "$lib/observability/navigation";
    import {
        setUsageDisplay,
        usageDisplay,
    } from "$lib/observability/usage-display.svelte";
    import type { MachineMetricName } from "@clowder/api/observability";
    import ChevronDown from "$lib/lunicons/ChevronDownIcon.svelte";
    import Hash from "$lib/lunicons/HashtagIcon.svelte";
    import Percent from "$lib/lunicons/PercentIcon.svelte";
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

    const { view }: { view: ObservabilityView } = $props();

    const overviewView = new Lazy(
        () =>
            import("$lib/components/observability/overview-view.svelte"),
    );

    const machinesView = new Lazy(
        () =>
            import("$lib/components/observability/machines-view.svelte"),
    );

    const dnsView = new Lazy(
        () => import("$lib/components/observability/dns-view.svelte"),
    );

    const servicesView = new Lazy(
        () =>
            import("$lib/components/observability/services-view.svelte"),
    );

    const healthView = new Lazy(
        () =>
            import("$lib/components/observability/health-view.svelte"),
    );

    const activeView = $derived.by(() => {
        switch (view) {
            case "overview":
                return overviewView;
            case "machines":
                return machinesView;
            case "dns":
                return dnsView;
            case "services":
                return servicesView;
            case "health":
                return healthView;
            default:
                return undefined;
        }
    });

    $effect(() => {
        activeView?.load();
    });

    const title = $derived(
        observabilityViews.find((item) => item.id === view)?.title,
    );

    const filters = useQueryStates(
        {
            clusters: parseAsArrayOf(parseAsString),
            machine: parseAsString.withDefault(""),
            q: parseAsString.withDefault(""),
            paused: parseAsBoolean.withDefault(false),
        },
        { shallow: true, scroll: false },
    );

    const range = useObservabilityRange();

    syncMetricCharts(range);

    const machineMetricNames = $derived(observabilityMetrics(view));

    const loadingTitles = {
        overview: ["Disk reads", "CPU", "Memory", "Network receive"],
        machines: ["CPU by mode", "Memory", "Disk I/O", "Network"],
        dns: ["DNS queries", "DNS collection"],
        services: [],
        health: ["Uncloud scrape health"],
        // HTTP traffic renders its own page (http-traffic.svelte), never this view.
        http: [],
        logs: [],
    } satisfies Record<ObservabilityView, string[]>;

    const list = createQuery(() =>
        orpc.cluster.listObservableClusters.queryOptions({
            enabled: browser,
        }),
    );

    const clusters = $derived(list.data ?? []);

    // Only Uncloud clusters are listed; any other cluster means the org runs Kubernetes only.
    const anyCluster = createQuery(() =>
        orpc.cluster.listClusters.queryOptions({
            input: {
                limit: 1,
                includeDiagnostics: false,
                includeSettingUp: false,
            },
            enabled: browser,
        }),
    );

    const kubernetesOnly = $derived(
        !clusters.length && !!anyCluster.data?.items.length,
    );

    // Without an explicit selection, open on a cluster with monitoring when one exists.
    const defaultCluster = $derived(
        clusters.find((cluster) => cluster.monitored) ?? clusters[0],
    );

    const selected = $derived(
        filters.clusters.current ??
            (defaultCluster ? [defaultCluster.id] : []),
    );

    const selection = $derived(
        clusters.filter((cluster) => selected.includes(cluster.id)),
    );

    // Only clusters with monitoring are queried; the rest would only answer "set up monitoring first".
    const monitoredSelection = $derived(
        selection.filter((cluster) => cluster.monitored),
    );

    const unmonitoredSelection = $derived(
        selection.filter((cluster) => !cluster.monitored),
    );

    // New samples land once per scrape, so refresh as often as the fastest selected cluster scrapes.
    const refresh = $derived(
        1000 *
            Math.min(
                30,
                ...monitoredSelection.map(
                    (cluster) => cluster.scrapeIntervalSeconds,
                ),
            ),
    );

    // Live refresh only makes sense for ranges ending now; a custom range is a fixed window.
    const options = $derived({
        enabled: browser,
        refetchInterval:
            filters.paused.current || range.custom
                ? (false as const)
                : refresh,
        retry: false,
        staleTime: refresh - 5_000,
    });

    const machineQueries = createQueries(() => ({
        queries: monitoredSelection.map((cluster) =>
            orpc.cluster.getObservabilityMachines.queryOptions({
                input: { clusterId: cluster.id },
                ...options,
            }),
        ),
    }));

    const serviceQueries = createQueries(() => ({
        queries: monitoredSelection.map((cluster) =>
            orpc.cluster.getObservabilityServices.queryOptions({
                input: { clusterId: cluster.id },
                ...options,
                enabled:
                    options.enabled &&
                    (view === "services" || view === "machines"),
            }),
        ),
    }));

    // The services table only shows latest values. Keep it on one window, so zooming its charts
    // neither refetches it nor changes which services they show.
    const tableRange = $derived(
        view === "services" ? ("1h" as const) : range.value,
    );

    const metricRequests = $derived(
        monitoredSelection.flatMap((cluster) =>
            machineMetricNames.map((name): MetricRequest => ({
                clusterId: cluster.id,
                name,
                range: tableRange,
            })),
        ),
    );

    // One query per metric so each chart renders as soon as its own data arrives. Each refresh fetches
    // only the newest samples; the series live in the browser's metric store.
    const metricQueries = createQueries(() => ({
        queries: metricRequests.map((request) => ({
            ...metricQueryOptions(request),
            ...options,
        })),
    }));

    const stored = useMetricSeries(() =>
        metricQueries.flatMap((query) =>
            query.data ? [query.data.window] : [],
        ),
    );

    const metricResults = $derived(
        metricQueries.map((query) => ({
            data: query.data && {
                ...query.data,
                series: stored.current.get(query.data.window) ?? [],
            },
            error: query.error,
            isPending: query.isPending,
        })),
    );

    const queries = $derived([
        ...machineQueries,
        ...(view === "services" ? serviceQueries : []),
        ...metricQueries,
    ]);

    // Background refetches settle one query at a time; recomputing every chart per response makes the page stutter,
    // so keep the previous result until the refresh finishes. New keys (range or cluster changes) still fill in progressively.
    const refetching = $derived(
        queries.some((query) => query.isFetching && !query.isPending),
    );

    let heldData: ClusterData[] = [];

    const data = $derived.by(() => {
        if (refetching && heldData.length) return heldData;

        heldData = monitoredSelection.flatMap(
            (cluster, index): ClusterData[] => {
                const machines = machineQueries[index];
                const services = serviceQueries[index];

                return machines && services
                    ? [
                          assembleCluster(
                              cluster,
                              machines,
                              services,
                              metricResults.slice(
                                  index * machineMetricNames.length,
                                  (index + 1) *
                                      machineMetricNames.length,
                              ),
                              machineMetricNames,
                          ),
                      ]
                    : [];
            },
        );

        return heldData;
    });

    const machines = $derived(machineList(data));

    const visibleMachines = $derived(
        machines.filter(
            (machine) =>
                !filters.machine.current ||
                machine.key === filters.machine.current,
        ),
    );

    /** Whether the first response for any of these metrics is still loading. */
    function metricPending(names: MachineMetricName[]) {
        return metricQueries.some(
            (query, index) =>
                names.includes(
                    machineMetricNames[
                        index % machineMetricNames.length
                    ],
                ) && query.isPending,
        );
    }

    /** Whether one cluster's table metrics among `names` are still loading. */
    function clusterMetricsPending(
        clusterIndex: number,
        names: readonly MachineMetricName[],
    ) {
        const offset = clusterIndex * machineMetricNames.length;

        return metricQueries
            .slice(offset, offset + machineMetricNames.length)
            .some((query, index) => {
                const name = machineMetricNames[index];

                return (
                    name !== undefined &&
                    names.includes(name) &&
                    query.isPending
                );
            });
    }

    const scrapeStep = $derived(
        Math.min(
            ...data.flatMap((cluster) =>
                cluster.available ? [cluster.step] : [],
            ),
        ),
    );

    const services = $derived(
        serviceRows(data, filters.machine.current),
    );

    const machineOptions = $derived([
        { value: "", label: "All machines" },
        ...machines.map((machine) => ({
            value: machine.key,
            label: `${machine.cluster.name} / ${machine.name}`,
        })),
    ]);

    // Show the skeleton only for the initial request; refetches keep the charts mounted.
    const pending = $derived(
        !data.some((cluster) => cluster.available) &&
            queries.some((query) => query.isPending),
    );

    const fetching = $derived(
        queries.some((query) => query.isFetching),
    );

    const start = $derived(
        Math.min(...data.map((cluster) => cluster.start), Infinity),
    );

    const end = $derived(
        Math.max(...data.map((cluster) => cluster.end), 0),
    );

    const serviceNames = [
        "serviceCpu",
        "serviceMemory",
        "serviceNetworkIn",
        "serviceNetworkOut",
    ] as const;

    // The charts show the top services among those matching the shared filter, matched per field like the table.
    const chartServices = $derived.by(() => {
        const query = filters.q.current.toLowerCase();

        return query
            ? services.filter((row) =>
                  [
                      row.name,
                      row.clusterName,
                      ...row.machines,
                      ...row.containers.map(containerLabel),
                  ].some((field) =>
                      field.toLowerCase().includes(query),
                  ),
              )
            : services;
    });

    // The table's queries only carry the latest sample, so fetch full history for each chart's own
    // top services only, once their rankings are complete instead of re-scoping as metrics land.
    const chartedIds = $derived(
        monitoredSelection.map((cluster, index) => {
            const ids: Record<
                (typeof serviceNames)[number],
                string[]
            > = {
                serviceCpu: [],
                serviceMemory: [],
                serviceNetworkIn: [],
                serviceNetworkOut: [],
            };

            if (
                serviceQueries[index]?.isPending ||
                clusterMetricsPending(index, serviceNames)
            )
                return ids;

            const top = (rank: typeof rankCpu) =>
                [
                    ...new Set(
                        topServices(chartServices, rank).flatMap(
                            (row) =>
                                row.clusterId === cluster.id
                                    ? [row.id]
                                    : [],
                        ),
                    ),
                ].toSorted();

            const traffic = top(rankTraffic);

            return {
                serviceCpu: top(rankCpu),
                serviceMemory: top(rankMemory),
                serviceNetworkIn: traffic,
                serviceNetworkOut: traffic,
            };
        }),
    );

    // The machines page lists containers with their latest values, kept apart from its charts so
    // zooming doesn't refetch them and a slow answer doesn't hold the charts back.
    const chartNames = $derived(
        view === "machines"
            ? observabilityMetrics("services")
            : serviceNames,
    );

    const chartRequests = $derived.by((): MetricRequest[] => {
        if (view === "machines")
            return monitoredSelection.flatMap((cluster) =>
                chartNames.map((name) => ({
                    clusterId: cluster.id,
                    name,
                    range: "1h" as const,
                })),
            );

        if (view !== "services") return [];

        return monitoredSelection.flatMap((cluster, index) =>
            serviceNames.map((name) => ({
                clusterId: cluster.id,
                name,
                range: range.value,
                serviceIds: chartedIds[index]?.[name] ?? [],
            })),
        );
    });

    const chartQueries = createQueries(() => ({
        queries: chartRequests.map((request) => ({
            ...metricQueryOptions(request),
            ...options,
            enabled:
                options.enabled && request.serviceIds?.length !== 0,
        })),
    }));

    const chartStored = useMetricSeries(() =>
        chartQueries.flatMap((query) =>
            query.data ? [query.data.window] : [],
        ),
    );

    const chartResults = $derived(
        chartQueries.map((query) => ({
            data: query.data && {
                ...query.data,
                series:
                    chartStored.current.get(query.data.window) ?? [],
            },
            error: query.error,
            isPending: query.isPending,
        })),
    );

    const chartsPending = $derived(
        chartQueries.some(
            (query, index) =>
                chartRequests[index]?.serviceIds?.length !== 0 &&
                query.isPending,
        ),
    );

    const chartsRefetching = $derived(
        (view === "services" && refetching) ||
            chartQueries.some(
                (query) => query.isFetching && !query.isPending,
            ),
    );

    /** Whether a cluster's containers or their metrics are still loading, whatever the others do. */
    function containersPending(clusterId: string) {
        return (
            monitoredSelection.some(
                (cluster, index) =>
                    cluster.id === clusterId &&
                    serviceQueries[index]?.isPending,
            ) ||
            chartRequests.some(
                (request, index) =>
                    request.clusterId === clusterId &&
                    chartQueries[index]?.isPending,
            )
        );
    }

    let heldChartData: ClusterData[] = [];

    const chartData = $derived.by(() => {
        if (chartsRefetching && heldChartData.length)
            return heldChartData;

        heldChartData = monitoredSelection.flatMap(
            (cluster, index): ClusterData[] => {
                const machines = machineQueries[index];
                const services = serviceQueries[index];

                return machines && services
                    ? [
                          assembleCluster(
                              cluster,
                              machines,
                              services,
                              chartResults.slice(
                                  index * chartNames.length,
                                  (index + 1) * chartNames.length,
                              ),
                              chartNames,
                          ),
                      ]
                    : [];
            },
        );

        return heldChartData;
    });

    // The charts' own window, held together with their lines while another range loads.
    const chartStart = $derived(
        Math.min(...chartData.map((cluster) => cluster.start), end),
    );

    const chartEnd = $derived(
        Math.max(...chartData.map((cluster) => cluster.end), 0) ||
            end,
    );

    const nextServiceCharts: ServiceChart[] = $derived([
        {
            title: "CPU by service",
            unit: "percent",
            series: serviceSeries(
                chartData,
                chartServices,
                ["serviceCpu"],
                rankCpu,
            ),
        },
        {
            title: "Memory by service",
            unit: "bytes",
            series: serviceSeries(
                chartData,
                chartServices,
                ["serviceMemory"],
                rankMemory,
            ),
        },
        {
            title: "Network by service",
            unit: "rate",
            series: serviceSeries(
                chartData,
                chartServices,
                ["serviceNetworkIn", "serviceNetworkOut"],
                rankTraffic,
            ),
        },
    ]);

    // createQueries cannot keep previous data when the top-service IDs change.
    // Retain the lines and their legends together until the new history is ready.
    const chartScope = $derived(
        JSON.stringify([
            selected,
            filters.machine.current,
            filters.q.current,
            range.value,
        ]),
    );

    const showServiceSkeleton = $derived(
        chartsPending &&
            nextServiceCharts.every(
                (chart) => chart.series.length === 0,
            ),
    );

    let heldServiceCharts:
        | { scope: string; charts: ServiceChart[] }
        | undefined;

    const serviceCharts = $derived.by(() => {
        if (chartsPending && heldServiceCharts?.scope === chartScope)
            return heldServiceCharts.charts;

        heldServiceCharts = {
            scope: chartScope,
            charts: nextServiceCharts,
        };

        return nextServiceCharts;
    });

    useHeaderActions(toolbar);

    function toggleCluster(id: string) {
        void filters.set({
            clusters: selected.includes(id)
                ? selected.filter((item) => item !== id)
                : [...selected, id],
            machine: "",
        });
    }
</script>

<svelte:head>
    <title>{title} / Clowder</title>
</svelte:head>

{#snippet toolbar()}
    <div
        class="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end"
    >
        <Popover>
            <PopoverTrigger
                class={buttonVariants({
                    variant: "outline",
                    size: "sm",
                })}
                disabled={list.isPending}
            >
                Clusters: {selection.length === 1
                    ? selection[0].name
                    : `${selection.length} selected`}<ChevronDown
                    class="ml-2 size-4"
                />
            </PopoverTrigger>
            <PopoverContent
                align="start"
                class="w-72 **:data-[slot=popover-viewport]:p-1"
            >
                <div class="max-h-72 w-full space-y-1 overflow-auto">
                    <p
                        class="px-2 py-1 text-xs font-medium text-muted-foreground"
                    >
                        Select clusters
                    </p>
                    {#each clusters as cluster (cluster.id)}
                        <label
                            class="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm hover:bg-muted"
                        >
                            <Checkbox
                                checked={selected.includes(
                                    cluster.id,
                                )}
                                onCheckedChange={() =>
                                    toggleCluster(cluster.id)}
                            />
                            <span class="truncate">
                                {cluster.name}
                            </span>
                        </label>
                    {/each}
                </div>
            </PopoverContent>
        </Popover>
        <!-- Machine, range and live controls only apply to clusters with monitoring. -->
        {#if monitoredSelection.length}
            {#if view === "machines"}
                <ToggleGroup
                    variant="outline"
                    size="sm"
                    aria-label="Show usage as"
                    value={[usageDisplay.current]}
                    onValueChange={(next) => {
                        // Pressing the active button would clear the group; keep the current choice then.
                        if (
                            next[0] === "percent" ||
                            next[0] === "absolute"
                        )
                            setUsageDisplay(next[0]);
                    }}
                >
                    <ToggleGroupItem
                        value="percent"
                        aria-label="Percentages"
                        title="Percentages"
                    >
                        <Percent aria-hidden="true" />
                    </ToggleGroupItem>
                    <ToggleGroupItem
                        value="absolute"
                        aria-label="Numbers"
                        title="Numbers"
                    >
                        <Hash aria-hidden="true" />
                    </ToggleGroupItem>
                </ToggleGroup>
            {/if}
            <!-- The machines page picks its machine with tabs instead. -->
            {#if view !== "machines"}
                <Select
                    value={filters.machine.current}
                    items={machineOptions}
                    onValueChange={(value) => {
                        filters.machine.current = value ?? "";
                    }}
                >
                    <SelectTrigger
                        aria-label="Filter by machine"
                        class="min-w-36 flex-1 sm:w-52 sm:flex-none"
                    >
                        <SelectValue placeholder="All machines" />
                    </SelectTrigger>
                    <SelectContent>
                        {#each machineOptions as option (option.value)}<SelectItem
                                value={option.value}
                                label={option.label}
                            />{/each}
                    </SelectContent>
                </Select>
            {/if}
            <RangeControls
                {range}
                bind:paused={filters.paused.current}
                fetching={fetching ||
                    serviceQueries.some(
                        (query) => query.isFetching,
                    ) ||
                    chartQueries.some((query) => query.isFetching)}
                onrefresh={() => {
                    for (const query of [...queries, ...chartQueries])
                        void query.refetch();

                    // Not among the machines page's `queries`, which hold its charts.
                    if (view === "machines")
                        for (const query of serviceQueries)
                            void query.refetch();
                }}
            />
        {/if}
    </div>
{/snippet}

<div
    class={[
        "min-w-0 w-full space-y-4 overflow-x-clip pt-4 sm:space-y-6 sm:pt-6",
        (view === "services" || view === "overview") &&
            "xl:flex xl:min-h-0 xl:flex-1 xl:flex-col",
    ]}
>
    {#if list.isError}<Alert variant="error">
            <AlertDescription>
                Could not load clusters. <button
                    class="underline"
                    onclick={() => list.refetch()}
                >
                    Try again
                </button>
            </AlertDescription>
        </Alert>{/if}
    {#if list.isPending || pending}
        {#if view === "services" && servicesView.current}
            <servicesView.current
                services={[]}
                charts={nextServiceCharts}
                loading
                tableLoading
                start={0}
                end={0}
                bind:search={
                    () => filters.q.current,
                    (value) => (filters.q.current = value)
                }
            />
        {:else}
            <div class="grid gap-4 lg:grid-cols-2">
                {#each loadingTitles[view] as heading, index (heading)}
                    <Frame
                        class={index === 0 ||
                        heading === "CPU per machine"
                            ? "min-w-0 lg:col-span-2"
                            : "min-w-0"}
                    >
                        <FrameHeader>
                            <FrameTitle>{heading}</FrameTitle>
                        </FrameHeader>
                        <FramePanel class="min-w-0 p-4">
                            <ChartSkeleton
                                label={`Loading ${heading}`}
                                legend={view === "machines"}
                            />
                        </FramePanel>
                    </Frame>
                {/each}
            </div>
        {/if}
    {/if}
    {#each unmonitoredSelection as cluster (cluster.id)}
        <Alert variant="warning">
            <AlertTitle>{cluster.name}</AlertTitle>
            <AlertDescription>
                <p>Initialize monitoring to collect metrics.</p>
                <a
                    class="w-fit underline underline-offset-2"
                    href={`/clusters/${cluster.id}`}
                >
                    Open cluster
                </a>
            </AlertDescription>
        </Alert>
    {/each}
    {#each data as cluster (cluster.id)}
        {#if cluster.reason}
            <Alert variant="warning">
                <AlertTitle>{cluster.name}</AlertTitle>
                <AlertDescription>
                    <p>
                        {cluster.reason === "uninitialized"
                            ? "Initialize monitoring to collect metrics."
                            : "Monitoring is unreachable. Other clusters remain available."}
                    </p>
                    <a
                        class="w-fit underline underline-offset-2"
                        href={`/clusters/${cluster.id}`}
                    >
                        Open cluster
                    </a>
                </AlertDescription>
            </Alert>
        {:else if cluster.unavailable.length}
            <Alert variant="info">
                <AlertDescription>
                    {cluster.name}: some metrics are unavailable ({cluster.unavailable.join(
                        ", ",
                    )}). Available charts are shown below.
                </AlertDescription>
            </Alert>
        {/if}
    {/each}
    {#if !list.isPending && !selection.length}
        <Empty>
            <EmptyHeader>
                <EmptyTitle>
                    {clusters.length
                        ? "Select a cluster"
                        : kubernetesOnly
                          ? "No Uncloud clusters"
                          : "No clusters yet"}
                </EmptyTitle><EmptyDescription>
                    {clusters.length
                        ? "Choose one or more clusters to view their machines and services."
                        : kubernetesOnly
                          ? "This page covers Uncloud clusters. A Kubernetes cluster's usage is on its page and in each resource's Metrics tab."
                          : "Add a cluster and initialize monitoring to see system usage."}
                </EmptyDescription>
            </EmptyHeader>
            <a
                class={buttonVariants({ variant: "outline" })}
                href="/clusters"
            >
                Open clusters
            </a>
        </Empty>
    {:else if data.some((cluster) => cluster.available)}
        {#if activeView?.error}
            <LazyError
                error={activeView.error}
                onretry={() => activeView.retry()}
            />
        {:else if view === "overview" && overviewView.current}
            <overviewView.current
                {visibleMachines}
                {start}
                {end}
                {metricPending}
            />
        {:else if view === "machines" && machinesView.current}
            <machinesView.current
                {machines}
                {start}
                {end}
                {metricPending}
                filesystemsLoading={metricPending([
                    "filesystemUsed",
                    "filesystemTotal",
                ])}
                containerData={chartData}
                {containersPending}
                bind:search={
                    () => filters.q.current,
                    (value) => (filters.q.current = value)
                }
                bind:machine={
                    () => filters.machine.current,
                    (value) => (filters.machine.current = value)
                }
            />
        {:else if view === "dns" && dnsView.current}
            <dnsView.current
                {visibleMachines}
                {start}
                {end}
                loading={metricPending(["dnsQueries"])}
            />
        {:else if view === "services" && servicesView.current}
            <servicesView.current
                {services}
                charts={serviceCharts}
                loading={showServiceSkeleton}
                tableLoading={!services.length &&
                    serviceQueries.some((query) => query.isPending)}
                start={chartStart}
                end={chartEnd}
                bind:search={
                    () => filters.q.current,
                    (value) => (filters.q.current = value)
                }
            />
        {:else if view === "health" && healthView.current}
            <healthView.current
                {visibleMachines}
                {start}
                {end}
                step={scrapeStep}
                loading={metricPending(["dnsAvailability"])}
            />
        {/if}
        <!--  removing this removes scrolling on the metrics page
        <p class="text-xs text-muted-foreground">
            Charts show the selected range; numbers show its latest
            sample. Gaps mean missing data. {pending ||
            data.some((cluster) => !cluster.available)
                ? "Totals include reporting clusters only."
                : ""}
        </p> -->
    {/if}
</div>
