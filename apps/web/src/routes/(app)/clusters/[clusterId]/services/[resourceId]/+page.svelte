<script lang="ts">
    import { page } from "$app/state";
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import {
        setCanvasClock,
        setCanvasCluster,
    } from "$lib/components/canvas/context";
    import ApplyBar from "$lib/components/canvas/controls/apply-bar.svelte";
    import { deploysFromSpec } from "$lib/components/canvas/graph";
    import { clusterImageSizes } from "$lib/components/canvas/panel/cluster-image-sizes";
    import LazyError from "$lib/components/shared/lazy-error.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Empty,
        EmptyContent,
        EmptyDescription,
        EmptyHeader,
        EmptyMedia,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        streamErrorToast,
        subscribeToStream,
    } from "$lib/deployments/stream";
    import { DEPLOYMENT_REFRESH_MS } from "$lib/deployments/live-list.svelte";
    import { Lazy } from "$lib/lazy.svelte";
    import { containerInfo } from "$lib/resources/container-info";
    import { imageIcon } from "$lib/resources/image-icons";
    import { createQuery } from "@tanstack/svelte-query";
    import {
        parseAsString,
        parseAsStringLiteral,
        useQueryState,
    } from "nuqs-svelte";
    import ArrowLeft from "$lib/lunicons/ArrowLeftIcon.svelte";
    import Box from "$lib/lunicons/CubeIcon.svelte";
    import Hammer from "$lib/lunicons/HammerIcon.svelte";
    import Pulse from "$lib/lunicons/ActivityIcon.svelte";
    import { onMount } from "svelte";

    useHeaderActions(serviceActions);

    const clusterId = $derived(page.params.clusterId ?? "");

    const resourceId = $derived(page.params.resourceId ?? "");

    const clock = $state({ now: Date.now() });

    setCanvasClock(clock);

    const clusterQuery = createQuery(() =>
        orpc.cluster.getCluster.queryOptions({
            input: { clusterId },
            enabled: clusterId.length > 0,
        }),
    );

    const cluster = $derived(clusterQuery.data);

    const internalProjectId = $derived(
        cluster?.internalProjectId ?? "",
    );

    setCanvasCluster({
        get id() {
            return clusterId;
        },
        get kubernetes() {
            return cluster?.kind === "kubernetes";
        },
        get capabilities() {
            return cluster?.kubernetes?.capabilities ?? null;
        },
    });

    const resourcesQuery = createQuery(() =>
        orpc.resources.listResources.queryOptions({
            input: { projectId: internalProjectId },
            enabled: internalProjectId.length > 0,
        }),
    );

    const graphQuery = createQuery(() =>
        orpc.resources.getProjectGraph.queryOptions({
            input: { projectId: internalProjectId },
            enabled: internalProjectId.length > 0,
        }),
    );

    const containersQuery = createQuery(() =>
        orpc.resources.getProjectContainers.queryOptions({
            input: {
                clusterId,
                projectId: internalProjectId,
            },
            enabled:
                clusterId.length > 0 && internalProjectId.length > 0,
            refetchInterval: 30_000,
        }),
    );

    const resource = $derived(
        resourcesQuery.data?.find((item) => item.id === resourceId),
    );

    const graphEntry = $derived(
        graphQuery.data?.resources.find(
            (item) => item.id === resourceId,
        ),
    );

    const isMonitoring = $derived(
        Boolean(
            cluster?.monitoringResourceId &&
            cluster.monitoringResourceId === resourceId,
        ),
    );

    const isCaddy = $derived(
        Boolean(
            cluster?.caddyResourceId &&
            cluster.caddyResourceId === resourceId,
        ),
    );

    const icon = $derived(isCaddy ? imageIcon("caddy") : null);

    const allTabs = [
        "compose",
        "variables",
        "deployments",
        "metrics",
        "logs",
        "terminal",
    ] as const;

    const tabLabels: Record<(typeof allTabs)[number], string> = {
        compose: "Compose",
        variables: "Variables",
        deployments: "Deployments",
        metrics: "Metrics",
        logs: "Logs",
        terminal: "Terminal",
    };

    // terminal.open intentionally blocks Monitoring (managed) and Caddy (ingress service).
    const visibleTabs = $derived(
        isMonitoring
            ? (["metrics", "logs", "compose"] as const)
            : isCaddy
              ? ([
                    "compose",
                    "variables",
                    "deployments",
                    "metrics",
                    "logs",
                ] as const)
              : ([
                    "deployments",
                    "compose",
                    "variables",
                    "metrics",
                    "logs",
                    "terminal",
                ] as const),
    );

    const urlOptions = {
        history: "push",
        shallow: true,
        scroll: false,
    } as const;

    const tab = useQueryState(
        "tab",
        parseAsStringLiteral(allTabs).withOptions(urlOptions),
    );

    const deployment = useQueryState(
        "deployment",
        parseAsString.withOptions(urlOptions),
    );

    const active = $derived(
        tab.current &&
            visibleTabs.some((name) => name === tab.current)
            ? tab.current
            : visibleTabs[0],
    );

    const fullBleed = $derived(
        active === "logs" ||
            active === "terminal" ||
            active === "deployments" ||
            active === "compose",
    );

    const split = $derived(active === "deployments");

    // Live container health derived from the sidecar, so Monitoring never reads offline.
    const containerStatus = $derived.by(() => {
        const list = containersQuery.data?.[resourceId];

        if (!list) return null;

        if (list.length === 0)
            return {
                label: "Not running",
                variant: "secondary" as const,
            };

        const parsed = list.map(({ container }) =>
            containerInfo(container),
        );

        const healthy = parsed.filter(
            (info) =>
                info.status === "running" &&
                info.health !== "unhealthy" &&
                info.health !== "starting",
        ).length;

        if (healthy === list.length)
            return {
                label:
                    list.length === 1
                        ? "Running"
                        : `${healthy} / ${list.length} healthy`,
                variant: "success" as const,
            };

        if (parsed.some((info) => info.health === "unhealthy"))
            return {
                label: `${healthy} / ${list.length} healthy`,
                variant: "error" as const,
            };

        if (
            parsed.some(
                (info) =>
                    info.status === "running" &&
                    info.health === "starting",
            )
        )
            return {
                label:
                    list.length === 1
                        ? "Starting"
                        : `Starting (${healthy} / ${list.length} healthy)`,
                variant: "warning" as const,
            };

        return {
            label: `${healthy} / ${list.length} running`,
            variant: "warning" as const,
        };
    });

    const changes = $derived(
        cluster && !isMonitoring && resource && graphEntry?.changed
            ? [
                  {
                      resource,
                      removed: graphEntry.removed,
                      pendingDelete: graphEntry.pendingDelete,
                  },
              ]
            : [],
    );

    const deploymentsTab = new Lazy(
        () =>
            import("$lib/components/canvas/panel/canvas-deployments.svelte"),
    );

    const deploymentLogs = new Lazy(
        () =>
            import("$lib/components/canvas/panel/canvas-deployment-logs.svelte"),
    );

    // An open deployment brings its own header and tabs, so it replaces the service's.
    const deploymentOpen = $derived(
        Boolean(deployment.current && deploymentLogs.current),
    );

    const resourceLogs = new Lazy(
        () =>
            import("$lib/components/canvas/panel/canvas-resource-logs.svelte"),
    );

    const metricsView = new Lazy(
        () =>
            import("$lib/components/projects/resource-metrics-view.svelte"),
    );

    const composeTab = new Lazy(
        () =>
            import("$lib/components/canvas/panel/canvas-compose.svelte"),
    );

    const terminalTab = new Lazy(
        () =>
            import("$lib/components/canvas/panel/canvas-terminal.svelte"),
    );

    const variablesTab = new Lazy(
        () =>
            import("$lib/components/canvas/panel/canvas-variables.svelte"),
    );

    const activeSlot = $derived.by(() => {
        switch (active) {
            case "deployments":
                return deploymentsTab;
            case "variables":
                return variablesTab;
            case "compose":
                return composeTab;
            case "metrics":
                return metricsView;
            case "logs":
                return resourceLogs;
            case "terminal":
                return terminalTab;
            default:
                return metricsView;
        }
    });

    $effect(() => {
        activeSlot.load();
    });

    $effect(() => {
        if (deployment.current) deploymentLogs.load();
    });

    $effect(() => {
        if (clusterId && internalProjectId)
            void queryClient.prefetchQuery(
                clusterImageSizes(clusterId, internalProjectId),
            );
    });

    const loading = $derived(
        clusterQuery.isPending ||
            (Boolean(internalProjectId) &&
                (resourcesQuery.isPending || graphQuery.isPending)),
    );

    const error = $derived(
        clusterQuery.error ??
            resourcesQuery.error ??
            graphQuery.error,
    );

    const watchToast = streamErrorToast();

    onMount(() => {
        const timer = setInterval(() => {
            clock.now = Date.now();
        }, 30_000);

        let refreshTimer: ReturnType<typeof setTimeout> | undefined;

        const refresh = () => {
            refreshTimer = undefined;

            for (const queryKey of [
                orpc.resources.listResources.key(),
                orpc.resources.getProjectGraph.key(),
                orpc.resources.getProjectContainers.key(),
                orpc.cluster.listAllDeployments.key(),
            ])
                void queryClient.invalidateQueries({ queryKey });
        };

        const stop = subscribeToStream(
            (signal) =>
                watchToast.connected(
                    client.cluster.watchDeployments(undefined, {
                        signal,
                    }),
                ),
            () => {
                watchToast.clear();
                refreshTimer ??= setTimeout(
                    refresh,
                    DEPLOYMENT_REFRESH_MS,
                );
            },
            (streamError, reconnecting) =>
                watchToast.show(streamError, reconnecting),
        );

        return () => {
            clearInterval(timer);
            clearTimeout(refreshTimer);
            stop();
            watchToast.clear();
        };
    });
</script>

<svelte:head>
    <title>
        {resource?.name ?? "Service"} / {cluster?.name ?? "Cluster"} / Clowder
    </title>
</svelte:head>

{#snippet serviceActions()}
    {#if changes.length > 0 && internalProjectId}
        <ApplyBar projectId={internalProjectId} {changes} />
    {:else if isMonitoring}
        <Badge variant="secondary">
            {cluster?.monitoringEdited ? "Edited" : "System-managed"}
        </Badge>
    {/if}
{/snippet}

<div class="flex min-h-0 flex-1 flex-col p-4 sm:p-6">
    {#if loading}
        <Skeleton
            loading
            label="Loading service"
            class="flex min-h-0 flex-1 flex-col"
        >
            <Frame class="min-h-0 flex-1">
                <div
                    class="flex items-center gap-4 px-4 pt-5 pb-4 sm:px-8 sm:pt-6"
                >
                    <div class="h-7 w-44 rounded bg-muted"></div>
                    <div class="h-5 w-24 rounded bg-muted"></div>
                </div>
                <div class="flex gap-8 px-4 pb-3 sm:px-8">
                    <div class="h-5 w-16 rounded bg-muted"></div>
                    <div class="h-5 w-14 rounded bg-muted"></div>
                    <div class="h-5 w-20 rounded bg-muted"></div>
                </div>
                <FramePanel class="min-h-0 flex-1 bg-card" />
            </Frame>
        </Skeleton>
    {:else if error}
        <Alert variant="error">
            <AlertDescription>
                Unable to load this service: {error.message}
            </AlertDescription>
        </Alert>
    {:else if !cluster || !resource}
        <Empty framed class="my-auto">
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <Box aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>Service not found</EmptyTitle>
                <EmptyDescription>
                    This cluster service may have been removed or
                    belongs to another cluster.
                </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
                <Button size="sm" href={`/clusters/${clusterId}`}>
                    <ArrowLeft class="size-4" aria-hidden="true" />
                    Back to cluster
                </Button>
            </EmptyContent>
        </Empty>
    {:else}
        <Frame class="min-h-0 flex-1">
            {#if !deploymentOpen}
                <header
                    class="flex flex-wrap items-center justify-between gap-4 px-4 pt-5 pb-4 sm:px-8 sm:pt-6"
                >
                    <div class="flex min-w-0 items-center gap-3">
                        {#if isMonitoring}
                            <Pulse
                                class="size-7 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                            />
                        {:else if icon}
                            <img
                                src={icon}
                                alt=""
                                aria-hidden="true"
                                class="size-7 shrink-0 object-contain"
                            />
                        {:else}
                            <Hammer
                                class="size-7 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                            />
                        {/if}
                        <h1
                            class="min-w-0 truncate text-2xl font-semibold"
                        >
                            {resource.name}
                        </h1>
                        {#if containerStatus}
                            <Badge variant={containerStatus.variant}>
                                {containerStatus.label}
                            </Badge>
                        {/if}
                    </div>
                    <Button
                        variant="outline"
                        size="sm"
                        href={`/clusters/${clusterId}`}
                    >
                        <ArrowLeft
                            class="size-4"
                            aria-hidden="true"
                        />
                        Back to cluster
                    </Button>
                </header>

                <div
                    class="no-scrollbar flex shrink-0 gap-8 overflow-x-auto px-4 sm:px-8"
                    role="tablist"
                    aria-label="{resource.name} sections"
                >
                    {#each visibleTabs as name (name)}
                        <button
                            type="button"
                            role="tab"
                            aria-selected={active === name}
                            class={[
                                "relative shrink-0 pb-3 text-base transition-colors",
                                active === name
                                    ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-foreground"
                                    : "text-muted-foreground hover:text-foreground",
                            ]}
                            onclick={() => {
                                // An open deployment covers every tab.
                                void deployment.set(null);
                                void tab.set(name);
                            }}
                        >
                            {tabLabels[name]}
                        </button>
                    {/each}
                </div>
            {/if}

            <FramePanel
                class={[
                    "min-h-0 flex-1 bg-card p-0",
                    active === "logs" ||
                    active === "terminal" ||
                    active === "deployments" ||
                    active === "compose"
                        ? "overflow-hidden"
                        : "overflow-y-auto",
                    !fullBleed && "px-5 py-6 sm:px-8 sm:py-8",
                    split &&
                        "rounded-none border-0 bg-transparent shadow-none before:hidden",
                ]}
                role="tabpanel"
            >
                {#if deployment.current}
                    {#key deployment.current}
                        {#if deploymentLogs.error}
                            <LazyError
                                error={deploymentLogs.error}
                                onretry={() => deploymentLogs.retry()}
                            />
                        {:else if deploymentLogs.current}
                            <deploymentLogs.current
                                deploymentId={deployment.current}
                                name={resource.name}
                                {icon}
                                redeploy={!isMonitoring &&
                                !graphEntry?.changed &&
                                deploysFromSpec(resource.type)
                                    ? {
                                          projectId:
                                              resource.projectId,
                                          resourceId: resource.id,
                                      }
                                    : undefined}
                                onclose={() =>
                                    void deployment.set(null)}
                                onopen={(id) =>
                                    void deployment.set(id)}
                            />
                        {/if}
                    {/key}
                {:else if activeSlot.error}
                    <LazyError
                        error={activeSlot.error}
                        onretry={() => activeSlot.retry()}
                    />
                {:else if active === "deployments"}
                    {#if deploymentsTab.current}
                        <deploymentsTab.current
                            {clusterId}
                            {resource}
                            services={graphEntry?.services ?? []}
                            selectedService={undefined}
                            {icon}
                            changed={graphEntry?.changed ?? false}
                            internal
                        />
                    {/if}
                {:else if active === "variables"}
                    {#if variablesTab.current}
                        <variablesTab.current {resource} />
                    {/if}
                {:else if active === "compose"}
                    {#if composeTab.current}
                        <composeTab.current
                            {resource}
                            {clusterId}
                            monitoring={isMonitoring &&
                            cluster.canEditMonitoring
                                ? {
                                      edited: cluster.monitoringEdited,
                                  }
                                : undefined}
                        />
                    {/if}
                {:else if active === "metrics"}
                    {#if metricsView.current}
                        <metricsView.current
                            projectId={resource.projectId}
                            resourceId={resource.id}
                        />
                    {/if}
                {:else if active === "logs"}
                    {#if resourceLogs.current}
                        <resourceLogs.current
                            projectId={resource.projectId}
                            resourceId={resource.id}
                            serviceName={undefined}
                            focused={true}
                        />
                    {/if}
                {:else if active === "terminal"}
                    {#if terminalTab.current}
                        {#key resource.id}
                            <terminalTab.current
                                projectId={resource.projectId}
                                resourceId={resource.id}
                                service={undefined}
                            />
                        {/key}
                    {/if}
                {/if}
            </FramePanel>
        </Frame>
    {/if}
</div>
