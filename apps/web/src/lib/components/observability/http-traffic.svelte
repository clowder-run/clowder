<script lang="ts">
    import { browser } from "$app/environment";
    import { orpc } from "$lib/api/orpc";
    import { syncMetricCharts } from "$lib/components/observability/chart-sync";
    import HttpBreakdownBar from "$lib/components/observability/http-breakdown-bar.svelte";
    import HttpBreakdownPie from "$lib/components/observability/http-breakdown-pie.svelte";
    import HttpOverview from "$lib/components/observability/http-overview.svelte";
    import MetricChart from "$lib/components/observability/metric-chart.svelte";
    import { useObservabilityRange } from "$lib/components/observability/range";
    import RangeControls from "$lib/components/observability/range-controls.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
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
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import {
        bytes,
        count,
        duration,
        maxPoints,
        nameColors,
        onSharedGrid,
        percent,
        rateTotal,
        seriesColor,
        sumPoints,
        type ChartSeries,
    } from "$lib/observability";
    import {
        byService,
        hostOwners,
        perService,
        perStatus,
        quantilePoints,
        rangeQuantile,
    } from "$lib/observability/http";
    import {
        metricQueryOptions,
        useMetricSeries,
        type MetricRequest,
    } from "$lib/observability/metric-store.svelte";
    import ChevronDown from "$lib/lunicons/ChevronDownIcon.svelte";
    import ChartBar from "$lib/lunicons/BarChartIcon.svelte";
    import ChartLine from "$lib/lunicons/LineChartIcon.svelte";
    import Cube from "$lib/lunicons/CubeIcon.svelte";
    import Database from "$lib/lunicons/DatabaseIcon.svelte";
    import Timer from "$lib/lunicons/TimerIcon.svelte";
    import WarningCircle from "$lib/lunicons/AlertCircleIcon.svelte";
    import {
        httpTrafficMetricNames,
        type HttpBreakdown as Breakdown,
        type MetricPoint,
        type MetricSeries,
    } from "@clowder/api/observability";
    import {
        createQueries,
        createQuery,
        keepPreviousData,
    } from "@tanstack/svelte-query";
    import {
        parseAsArrayOf,
        parseAsBoolean,
        parseAsString,
        useQueryStates,
    } from "nuqs-svelte";

    const range = useObservabilityRange();

    syncMetricCharts(range);

    const filters = useQueryStates(
        {
            clusters: parseAsArrayOf(parseAsString),
            // Service IDs; empty means every service with a hostname.
            services: parseAsArrayOf(parseAsString).withDefault([]),
            paused: parseAsBoolean.withDefault(false),
        },
        { shallow: true, scroll: false },
    );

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

    const options = $derived({
        enabled: browser,
        refetchInterval:
            filters.paused.current || range.custom
                ? (false as const)
                : refresh,
        retry: false,
        staleTime: refresh - 5_000,
    });

    const inventories = createQueries(() => ({
        queries: monitoredSelection.map((cluster) =>
            orpc.cluster.getObservabilityServices.queryOptions({
                input: { clusterId: cluster.id },
                ...options,
            }),
        ),
    }));

    // Which hostnames each service answers on; the raw host series are summed per service with it.
    const routes = createQueries(() => ({
        queries: monitoredSelection.map((cluster) =>
            orpc.cluster.getHttpRoutes.queryOptions({
                input: { clusterId: cluster.id },
                ...options,
            }),
        ),
    }));

    const serviceInfo = $derived(
        new Map(
            inventories.flatMap((query) =>
                (query.data ?? []).map((service) => [
                    service.id,
                    service,
                ]),
            ),
        ),
    );

    const colors = $derived(
        nameColors(
            [...serviceInfo.values()].map((service) => service.name),
        ),
    );

    function serviceName(id: string) {
        return serviceInfo.get(id)?.name ?? id;
    }

    function serviceColor(id: string) {
        const name = serviceName(id);

        return colors.get(name) ?? seriesColor(name);
    }

    // Only services with an ingress hostname have traffic, so only they can be filtered on.
    const routedServices = $derived(
        monitoredSelection.flatMap((cluster, index) =>
            (routes[index]?.data ?? []).map((route) => ({
                ...route,
                id: route.serviceId,
                name: serviceName(route.serviceId),
                cluster,
            })),
        ),
    );

    // An ID in the URL that no longer has a hostname is ignored rather than emptying the page.
    const serviceFilter = $derived(
        filters.services.current.filter((id) =>
            routedServices.some((service) => service.id === id),
        ),
    );

    const requests = $derived(
        monitoredSelection.flatMap((cluster) =>
            httpTrafficMetricNames.map((name): MetricRequest => ({
                clusterId: cluster.id,
                name,
                range: range.value,
            })),
        ),
    );

    // Only the newest samples are fetched; the series live in the browser's metric store.
    const charts = createQueries(() => ({
        queries: requests.map((request) => ({
            ...metricQueryOptions(request),
            ...options,
        })),
    }));

    const stored = useMetricSeries(() =>
        charts.flatMap((query) =>
            query.data ? [query.data.window] : [],
        ),
    );

    type HostMetric = (typeof httpTrafficMetricNames)[number];

    function chartQuery(clusterIndex: number, name: HostMetric) {
        return charts[
            clusterIndex * httpTrafficMetricNames.length +
                httpTrafficMetricNames.indexOf(name)
        ];
    }

    /** One selected cluster's traffic, scoped to the service filter and summed per service once. */
    type Scope = {
        cluster: (typeof clusters)[number];
        hosts: { serviceId: string; hosts: string[] }[];
        start: number;
        step: number;
        requests: Map<string, MetricPoint[]>;
        errors: Map<string, MetricPoint[]>;
        bytes: Map<string, MetricPoint[]>;
        /** Each service's `le` buckets, so its quantile covers all of its hosts together. */
        buckets: Map<string, MetricSeries[]>;
        statuses: Map<string, MetricPoint[]>;
        /** P50, P95 and P99 over every host in scope. */
        latency: MetricPoint[][];
    };

    const quantiles = [
        ["p50", 0.5, "var(--chart-1)"],
        ["p95", 0.95, "var(--chart-3)"],
        ["p99", 0.99, "var(--chart-5)"],
    ] as const;

    // A service filter only scopes the clusters it has services in; the others are left out.
    const scopes = $derived(
        monitoredSelection.flatMap((cluster, index): Scope[] => {
            const all = routes[index]?.data ?? [];

            const hosts = serviceFilter.length
                ? all.filter((route) =>
                      serviceFilter.includes(route.serviceId),
                  )
                : all;

            if (serviceFilter.length && !hosts.length) return [];
            const owners = hostOwners(hosts);

            const raw = (name: HostMetric) =>
                stored.current.get(
                    chartQuery(index, name)?.data?.window ?? "",
                ) ?? [];

            const status = raw("httpHostStatus");
            const buckets = byService(raw("httpHostBuckets"), owners);

            return [
                {
                    cluster,
                    hosts,
                    start:
                        chartQuery(index, "httpHostStatus")?.data
                            ?.start ?? 0,
                    step:
                        chartQuery(index, "httpHostStatus")?.data
                            ?.step ?? 0,
                    requests: perService(status, owners),
                    errors: perService(
                        status.filter(
                            (item) => item.statusClass === "5xx",
                        ),
                        owners,
                    ),
                    bytes: perService(raw("httpHostBytes"), owners),
                    buckets,
                    statuses: perStatus(
                        [
                            ...byService(status, owners).values(),
                        ].flat(),
                    ),
                    latency: quantilePoints(
                        [...buckets.values()].flat(),
                        quantiles.map(([, quantile]) => quantile),
                    ),
                },
            ];
        }),
    );

    const multiCluster = $derived(scopes.length > 1);

    function serviceSeries(
        scope: Scope,
        name: string,
        points: Map<string, ChartSeries["points"]>,
    ): ChartSeries[] {
        return [...points].map(([serviceId, values]) => ({
            key: `${scope.cluster.id}:${name}:${serviceId}`,
            machineKey: `${scope.cluster.id}:${serviceId}`,
            label: multiCluster
                ? `${scope.cluster.name} / ${serviceName(serviceId)}`
                : serviceName(serviceId),
            color: serviceColor(serviceId),
            points: values,
        }));
    }

    /** Every cluster's series on one grid, so the overview's totals add clusters scraped at different intervals. */
    function sharedSeries(
        name: string,
        pick: (scope: Scope) => Map<string, ChartSeries["points"]>,
    ): ChartSeries[] {
        const series = scopes.flatMap((scope) =>
            serviceSeries(scope, name, pick(scope)).map((chart) => ({
                chart,
                step: scope.step,
            })),
        );

        const grid = onSharedGrid(
            series.map((item) => item.chart.points),
            series.map((item) => item.step),
        );

        return series.map(({ chart }, index) => ({
            ...chart,
            points: grid[index] ?? [],
        }));
    }

    const requestCharts = $derived(
        sharedSeries("requests", (scope) => scope.requests),
    );

    const bandwidthCharts = $derived(
        sharedSeries("bandwidth", (scope) => scope.bytes),
    );

    const latencyCharts = $derived(
        scopes.flatMap((scope) =>
            serviceSeries(
                scope,
                "latency",
                new Map(
                    [...scope.buckets].map(([serviceId, buckets]) => [
                        serviceId,
                        quantilePoints(buckets, [0.95])[0] ?? [],
                    ]),
                ),
            ),
        ),
    );

    const statusColors = new Map([
        ["1xx", "var(--muted-foreground)"],
        ["2xx", "var(--success)"],
        ["3xx", "var(--info)"],
        ["4xx", "var(--warning)"],
        ["5xx", "var(--destructive)"],
    ]);

    // Status classes are summed across clusters, keyed by class so the overview can pick 4xx and 5xx.
    const statusChart = $derived.by(() => {
        const parts = scopes.flatMap((scope) =>
            [...scope.statuses].map(([status, points]) => ({
                status,
                points,
                step: scope.step,
            })),
        );

        const aligned = onSharedGrid(
            parts.map((part) => part.points),
            parts.map((part) => part.step),
        );

        return [...statusColors].flatMap(([status, color]) => {
            const points = sumPoints(
                aligned.filter(
                    (_, index) => parts[index]?.status === status,
                ),
            );

            return points.length
                ? [{ key: status, label: status, color, points }]
                : [];
        });
    });

    // Each cluster's buckets give its own quantile; across clusters the slowest one is the honest figure.
    const percentiles = $derived(
        quantiles.map(([key, , color], index) => ({
            key,
            label: key,
            color,
            points: maxPoints(
                onSharedGrid(
                    scopes.map((scope) => scope.latency[index] ?? []),
                    scopes.map((scope) => scope.step),
                ),
            ),
        })),
    );

    const loadedCharts = $derived(
        charts.flatMap((item) => (item.data ? [item.data] : [])),
    );

    const start = $derived(
        Math.min(...loadedCharts.map((item) => item.start), Infinity),
    );

    const end = $derived(
        Math.max(...loadedCharts.map((item) => item.end), 0),
    );

    const step = $derived(
        Math.max(...loadedCharts.map((item) => item.step), 0),
    );

    const statuses = $derived(
        monitoredSelection.map((cluster, index) => ({
            cluster,
            status: chartQuery(index, "httpHostStatus")?.data?.status,
            error:
                routes[index]?.error ??
                chartQuery(index, "httpHostStatus")?.error,
        })),
    );

    const charting = $derived(
        statuses.some((item) => item.status === "ok"),
    );

    const chartsLoading = $derived(
        charts.some((item) => item.isPending),
    );

    // Visitor breakdowns come from access-log counters, so they stay a server query per cluster.
    const summaries = createQueries(() => ({
        queries: scopes.map((scope) =>
            orpc.cluster.getHttpSummary.queryOptions({
                input: {
                    clusterId: scope.cluster.id,
                    range: range.value,
                    serviceIds: serviceFilter.length
                        ? scope.hosts.map((route) => route.serviceId)
                        : undefined,
                },
                ...options,
                // A new filter keeps the old breakdowns on screen until its own arrive.
                placeholderData: keepPreviousData,
            }),
        ),
    }));

    const fetching = $derived(
        [...charts, ...summaries].some((item) => item.isFetching),
    );

    // Show the skeleton only for the initial request; refetches keep everything mounted.
    const pending = $derived(
        list.isPending ||
            [...inventories, ...routes].some(
                (item) => item.isPending,
            ) ||
            (!statuses.some((item) => item.status) &&
                charts.some((item) => item.isPending)),
    );

    // Range totals are worked out from the stored series: Σ rate × step, and bucket totals for P95.
    const rows = $derived(
        scopes
            .flatMap((scope) =>
                scope.hosts.map((route) => ({
                    key: `${scope.cluster.id}:${route.serviceId}`,
                    serviceId: route.serviceId,
                    hosts: route.hosts,
                    cluster: scope.cluster,
                    name: serviceName(route.serviceId),
                    color: serviceColor(route.serviceId),
                    requests: Math.round(
                        rateTotal(
                            scope.requests.get(route.serviceId) ?? [],
                            scope.start,
                            scope.step,
                        ) ?? 0,
                    ),
                    errors: Math.round(
                        rateTotal(
                            scope.errors.get(route.serviceId) ?? [],
                            scope.start,
                            scope.step,
                        ) ?? 0,
                    ),
                    bytes: Math.round(
                        rateTotal(
                            scope.bytes.get(route.serviceId) ?? [],
                            scope.start,
                            scope.step,
                        ) ?? 0,
                    ),
                    latency: rangeQuantile(
                        scope.buckets.get(route.serviceId) ?? [],
                        0.95,
                        scope.start,
                        scope.step,
                    ),
                })),
            )
            .toSorted(
                (a, b) =>
                    b.requests - a.requests ||
                    a.name.localeCompare(b.name),
            ),
    );

    const totals = $derived(
        chartsLoading
            ? { requests: null, errors: null, bytes: null }
            : {
                  requests: rows.reduce(
                      (sum, row) => sum + row.requests,
                      0,
                  ),
                  errors: rows.reduce(
                      (sum, row) => sum + row.errors,
                      0,
                  ),
                  bytes: rows.reduce(
                      (sum, row) => sum + row.bytes,
                      0,
                  ),
              },
    );

    const visitors = $derived(
        summaries.flatMap((item) =>
            item.data?.visitors ? [item.data.visitors] : [],
        ),
    );

    const visitorsLoading = $derived(
        summaries.some((item) => item.isPending),
    );

    // Clusters configured before visitor counting have no visitor table until re-initialized.
    const recordingVisitors = $derived(visitors.length > 0);

    const regions = new Intl.DisplayNames(undefined, {
        type: "region",
    });

    function countryName(code: string) {
        if (!code) return "Unknown location";

        try {
            return regions.of(code) ?? code;
        } catch {
            return code;
        }
    }

    const clientNames = new Map([
        ["desktop", "Desktop browsers"],
        ["mobile", "Mobile browsers"],
        ["bot", "Bots and scripts"],
        ["other", "Other clients"],
    ]);

    /** Sums every cluster's breakdown, largest first. */
    function merge(
        pick: (item: (typeof visitors)[number]) => Breakdown[],
        label: (key: string) => string,
    ) {
        const sums = new Map<string, number>();

        for (const item of visitors)
            for (const { key, requests } of pick(item))
                sums.set(key, (sums.get(key) ?? 0) + requests);

        return [...sums]
            .toSorted((a, b) => b[1] - a[1])
            .map(([key, requests]) => ({
                key,
                label: label(key),
                requests: Math.round(requests),
            }));
    }

    const countries = $derived(
        merge((item) => item.countries, countryName),
    );

    const clients = $derived(
        merge(
            (item) => item.clients,
            (key) => clientNames.get(key) ?? "Unknown",
        ),
    );

    const protocols = $derived(
        merge(
            (item) => item.protocols,
            (key) =>
                key.replace(/^HTTP\/([23])\.0$/u, "HTTP/$1") ||
                "Unknown",
        ),
    );

    let hovered = $state("");

    const filteredOut = $derived(
        serviceFilter.length > 0 && !scopes.length,
    );

    function toggle(ids: string[], id: string) {
        return ids.includes(id)
            ? ids.filter((item) => item !== id)
            : [...ids, id];
    }

    function toggleCluster(id: string) {
        void filters.set({
            clusters: toggle(selected, id),
            services: [],
        });
    }

    function toggleService(id: string) {
        void filters.set({
            services: toggle(serviceFilter, id),
        });
    }

    useHeaderActions(toolbar);
</script>

<svelte:head>
    <title>HTTP traffic · Observability · Clowder</title>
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
                            checked={selected.includes(cluster.id)}
                            onCheckedChange={() =>
                                toggleCluster(cluster.id)}
                        />
                        <span class="truncate">{cluster.name}</span>
                    </label>
                {/each}
            </PopoverContent>
        </Popover>
        {#if routedServices.length}
            <Popover>
                <PopoverTrigger
                    class={buttonVariants({
                        variant: "outline",
                        size: "sm",
                    })}
                >
                    Services: {serviceFilter.length
                        ? `${serviceFilter.length} selected`
                        : "All"}<ChevronDown class="ml-2 size-4" />
                </PopoverTrigger>
                <PopoverContent
                    align="start"
                    class="w-72 **:data-[slot=popover-viewport]:p-1"
                >
                    <div
                        class="flex items-center justify-between px-2 py-1"
                    >
                        <p
                            class="text-xs font-medium text-muted-foreground"
                        >
                            Filter services
                        </p>
                        {#if serviceFilter.length}
                            <Button
                                variant="ghost"
                                size="xs"
                                onclick={() =>
                                    void filters.set({
                                        services: [],
                                    })}
                            >
                                Show all
                            </Button>
                        {/if}
                    </div>
                    <div class="max-h-80 overflow-y-auto">
                        {#each routedServices as service (service.id)}
                            <label
                                class="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-sm hover:bg-muted"
                            >
                                <Checkbox
                                    checked={serviceFilter.includes(
                                        service.id,
                                    )}
                                    onCheckedChange={() =>
                                        toggleService(service.id)}
                                />
                                <span class="truncate">
                                    {monitoredSelection.length > 1
                                        ? `${service.cluster.name} / ${service.name}`
                                        : service.name}
                                </span>
                            </label>
                        {/each}
                    </div>
                </PopoverContent>
            </Popover>
        {/if}
        {#if monitoredSelection.length}
            <RangeControls
                {range}
                bind:paused={filters.paused.current}
                {fetching}
                onrefresh={() =>
                    [...charts, ...summaries].forEach(
                        (item) => void item.refetch(),
                    )}
            />
        {/if}
    </div>
{/snippet}

{#snippet breakdown(
    rows: ReturnType<typeof merge>,
    label: string,
    Chart: typeof HttpBreakdownBar,
)}
    {#if visitorsLoading && !recordingVisitors}
        <Skeleton loading label="Loading visitors">
            <div skullet-block class="h-40">Loading visitors</div>
        </Skeleton>
    {:else if !recordingVisitors}
        <p class="text-sm text-muted-foreground">
            Re-initialize monitoring on this cluster to record where
            requests come from.
        </p>
    {:else if rows.length}
        <Chart {label} {rows} />
    {:else}
        <p class="text-sm text-muted-foreground">
            No requests in this range.
        </p>
    {/if}
{/snippet}

<div class="min-w-0 w-full space-y-4 py-4 sm:space-y-6 sm:py-6">
    {#if list.isError}
        <Alert variant="error">
            <AlertDescription>
                Could not load clusters. <button
                    class="underline"
                    onclick={() => list.refetch()}
                >
                    Try again
                </button>
            </AlertDescription>
        </Alert>
    {/if}
    {#each unmonitoredSelection as cluster (cluster.id)}
        <Alert variant="warning">
            <AlertDescription>
                <span class="font-medium">{cluster.name}:</span>
                Initialize monitoring to record ingress traffic.
                <a
                    class="underline underline-offset-2"
                    href={`/clusters/${cluster.id}`}
                >
                    Open cluster
                </a>
            </AlertDescription>
        </Alert>
    {/each}
    {#each statuses as { cluster, status, error } (cluster.id)}
        {#if error}
            <Alert variant="warning">
                <AlertDescription>
                    <span class="font-medium">{cluster.name}:</span>
                    {error.message}
                    <a
                        class="underline underline-offset-2"
                        href={`/clusters/${cluster.id}`}
                    >
                        Open cluster
                    </a>
                </AlertDescription>
            </Alert>
        {:else if status === "no-routes"}
            <Alert variant="info">
                <AlertDescription>
                    <span class="font-medium">{cluster.name}:</span>
                    No services have an HTTP or HTTPS ingress hostname yet.
                    Add a domain to a service to record its traffic.
                </AlertDescription>
            </Alert>
        {:else if status === "not-collecting"}
            <Alert variant="info">
                <AlertDescription>
                    <span class="font-medium">{cluster.name}:</span>
                    No HTTP traffic recorded yet. Request metrics appear
                    after the first proxied request. If traffic is flowing,
                    check the Caddy settings on the cluster page.
                    <a
                        class="underline underline-offset-2"
                        href={`/clusters/${cluster.id}?tab=settings`}
                    >
                        Open cluster
                    </a>
                </AlertDescription>
            </Alert>
        {/if}
    {/each}
    {#if pending}
        <Skeleton loading label="Loading HTTP traffic">
            <div class="space-y-4 sm:space-y-6">
                <div
                    class="grid gap-1 sm:grid-cols-2 xl:grid-cols-[1fr_2fr_2fr_1fr]"
                >
                    {#each { length: 8 }, index (index)}<div
                            skullet-block
                            class="h-64 rounded-2xl"
                        >
                            Loading gauge
                        </div>{/each}
                </div>
                <div class="grid gap-1 sm:grid-cols-2 xl:grid-cols-4">
                    {#each { length: 4 }, index (index)}<div
                            skullet-block
                            class="h-48 rounded-2xl"
                        >
                            Loading chart
                        </div>{/each}
                </div>
                <div class="grid gap-4 lg:grid-cols-3">
                    {#each ["countries", "clients", "HTTP versions"] as item (item)}<div
                            skullet-block
                            class="h-56 rounded-2xl"
                        >
                            Loading {item}
                        </div>{/each}
                </div>
                <div skullet-block class="h-72 rounded-2xl">
                    Loading services
                </div>
            </div>
        </Skeleton>
    {:else if !selection.length}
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
                        ? "Choose a cluster to inspect ingress traffic."
                        : kubernetesOnly
                          ? "Ingress traffic is recorded through Caddy on Uncloud clusters. A Kubernetes cluster's traffic goes through its own Gateway or Ingress controller."
                          : "Create a cluster and initialize monitoring to record ingress traffic."}
                </EmptyDescription>
            </EmptyHeader>
        </Empty>
    {:else if filteredOut}
        <Empty>
            <EmptyHeader>
                <EmptyTitle>No matching services</EmptyTitle>
                <EmptyDescription>
                    None of the filtered services run on the selected
                    clusters.
                </EmptyDescription>
            </EmptyHeader>
            <Button
                variant="outline"
                size="sm"
                onclick={() => void filters.set({ services: [] })}
            >
                Show all services
            </Button>
        </Empty>
    {:else if charting}
        <HttpOverview
            requests={requestCharts}
            latency={latencyCharts}
            bandwidth={bandwidthCharts}
            status={statusChart}
            {percentiles}
            {start}
            {end}
            {step}
            loading={chartsLoading}
            {totals}
            bind:hovered
        />

        <div class="grid gap-4 lg:grid-cols-3">
            <Frame class="min-w-0">
                <FrameHeader>
                    <FrameTitle>Countries</FrameTitle>
                </FrameHeader>
                <FramePanel class="@container min-w-0 flex-1">
                    {@render breakdown(
                        countries,
                        "Requests by country",
                        HttpBreakdownPie,
                    )}
                </FramePanel>
                <p class="px-5 py-3 text-xs text-muted-foreground">
                    IP geolocation by <a
                        class="underline underline-offset-2"
                        href="https://db-ip.com"
                        target="_blank"
                        rel="noreferrer"
                    >
                        DB-IP
                    </a>
                </p>
            </Frame>
            <Frame class="min-w-0">
                <FrameHeader>
                    <FrameTitle>Clients</FrameTitle>
                </FrameHeader>
                <FramePanel class="min-w-0 flex-1">
                    {@render breakdown(
                        clients,
                        "Requests by client type",
                        HttpBreakdownBar,
                    )}
                </FramePanel>
            </Frame>
            <Frame class="min-w-0">
                <FrameHeader>
                    <FrameTitle>HTTP version</FrameTitle>
                </FrameHeader>
                <FramePanel class="min-w-0 flex-1">
                    {@render breakdown(
                        protocols,
                        "Requests by HTTP version",
                        HttpBreakdownBar,
                    )}
                </FramePanel>
            </Frame>
        </div>

        <Frame class="min-w-0">
            <FrameHeader>
                <FrameTitle>Services</FrameTitle>
            </FrameHeader>
            {#if chartsLoading && !rows.length}
                <FramePanel class="min-w-0 p-0">
                    <Skeleton loading label="Loading services">
                        <div skullet-block class="h-48">
                            Loading services
                        </div>
                    </Skeleton>
                </FramePanel>
            {:else}
                <Table variant="card">
                    <TableHeader>
                        <TableRow>
                            <TableHead>
                                <span
                                    class="inline-flex items-center gap-1.5"
                                >
                                    <Cube
                                        class="size-3.5 opacity-70"
                                        aria-hidden="true"
                                    />
                                    Service
                                </span>
                            </TableHead>
                            <TableHead class="text-right">
                                <span
                                    class="inline-flex items-center gap-1.5"
                                >
                                    <ChartLine
                                        class="size-3.5 opacity-70"
                                        aria-hidden="true"
                                    />
                                    Requests
                                </span>
                            </TableHead>
                            <TableHead class="w-28">
                                <span class="sr-only">
                                    Requests over time
                                </span>
                                <ChartBar
                                    class="size-3.5 opacity-70"
                                    aria-hidden="true"
                                />
                            </TableHead>
                            <TableHead class="text-right">
                                <span
                                    class="inline-flex items-center gap-1.5"
                                >
                                    <WarningCircle
                                        class="size-3.5 opacity-70"
                                        aria-hidden="true"
                                    />
                                    5xx
                                </span>
                            </TableHead>
                            <TableHead class="text-right">
                                <span
                                    class="inline-flex items-center gap-1.5"
                                >
                                    <Timer
                                        class="size-3.5 opacity-70"
                                        aria-hidden="true"
                                    />
                                    P95
                                </span>
                            </TableHead>
                            <TableHead class="text-right">
                                <span
                                    class="inline-flex items-center gap-1.5"
                                >
                                    <Database
                                        class="size-3.5 opacity-70"
                                        aria-hidden="true"
                                    />
                                    Data served
                                </span>
                            </TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {#each rows as row (row.key)}
                            {@const active = serviceFilter.includes(
                                row.serviceId,
                            )}
                            <TableRow
                                data-state={active
                                    ? "selected"
                                    : undefined}
                                style={`opacity: ${hovered && hovered !== row.key ? 0.5 : 1}`}
                                onpointerenter={() =>
                                    (hovered = row.key)}
                                onpointerleave={() => (hovered = "")}
                            >
                                <TableCell class="max-w-80">
                                    <button
                                        type="button"
                                        class="flex min-w-0 items-center gap-2 text-left"
                                        aria-pressed={active}
                                        title={active
                                            ? "Remove from the filter"
                                            : "Filter the page to this service"}
                                        onclick={() =>
                                            toggleService(
                                                row.serviceId,
                                            )}
                                    >
                                        <span
                                            class="size-2 shrink-0 rounded-full"
                                            style:background={row.color}
                                            aria-hidden="true"
                                        ></span>
                                        <span class="min-w-0">
                                            <span
                                                class="block truncate font-medium"
                                            >
                                                {multiCluster
                                                    ? `${row.cluster.name} / ${row.name}`
                                                    : row.name}
                                            </span>
                                            <span
                                                class="block truncate text-xs text-muted-foreground"
                                            >
                                                {row.hosts.join(", ")}
                                            </span>
                                        </span>
                                    </button>
                                </TableCell>
                                <TableCell
                                    class="text-right tabular-nums"
                                >
                                    {count(row.requests)}
                                </TableCell>
                                <TableCell class="w-28">
                                    <MetricChart
                                        compact
                                        class="h-6 w-24"
                                        series={requestCharts.filter(
                                            (series) =>
                                                series.machineKey ===
                                                row.key,
                                        )}
                                        unit="requests"
                                        {start}
                                        {end}
                                        loading={chartsLoading}
                                    />
                                </TableCell>
                                <TableCell
                                    class="text-right tabular-nums {row.errors
                                        ? 'text-destructive-foreground'
                                        : 'text-muted-foreground'}"
                                >
                                    {row.requests
                                        ? percent(
                                              (100 * row.errors) /
                                                  row.requests,
                                          )
                                        : "—"}
                                </TableCell>
                                <TableCell
                                    class="text-right tabular-nums"
                                >
                                    {duration(row.latency)}
                                </TableCell>
                                <TableCell
                                    class="text-right tabular-nums"
                                >
                                    {bytes(row.bytes)}
                                </TableCell>
                            </TableRow>
                        {/each}
                    </TableBody>
                </Table>
            {/if}
        </Frame>
    {/if}
</div>
