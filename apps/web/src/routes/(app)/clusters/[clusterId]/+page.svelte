<script lang="ts">
    import { goto } from "$app/navigation";
    import { page } from "$app/state";
    import AddMachineDialog from "$lib/components/clusters/add-machine-dialog.svelte";
    import ClusterBackupsCard from "$lib/components/backups/cluster-backups-card.svelte";
    import ClusterBuildersCard from "$lib/components/clusters/cluster-builders-card.svelte";
    import ClusterCaddyCard from "$lib/components/clusters/cluster-caddy-card.svelte";
    import ClusterConnectionsMatrix from "$lib/components/clusters/cluster-connections-matrix.svelte";
    import ClusterDomainCard from "$lib/components/clusters/cluster-domain-card.svelte";
    import ClusterDomainDialog from "$lib/components/clusters/cluster-domain-dialog.svelte";
    import ClusterMachinesTable from "$lib/components/clusters/cluster-machines-table.svelte";
    import ClusterMonitoringCard from "$lib/components/clusters/cluster-monitoring-card.svelte";
    import ClusterStatStrip from "$lib/components/clusters/cluster-stat-strip.svelte";
    import ClusterSummaryStrip from "$lib/components/clusters/cluster-summary-strip.svelte";
    import EditSidecarDialog from "$lib/components/clusters/edit-sidecar-dialog.svelte";
    import InitializeClusterDialog from "$lib/components/clusters/initialize-cluster-dialog.svelte";
    import ImportWorkloadsDialog from "$lib/components/clusters/import-workloads-dialog.svelte";
    import KubernetesMonitoringDialog from "$lib/components/clusters/kubernetes-monitoring-dialog.svelte";
    import KubernetesGatewayCard from "$lib/components/clusters/kubernetes-gateway-card.svelte";
    import KubernetesNamespacesCard from "$lib/components/clusters/kubernetes-namespaces-card.svelte";
    import KubernetesCapabilitiesAlert from "$lib/components/clusters/kubernetes-capabilities-alert.svelte";
    import KubernetesInventory from "$lib/components/clusters/kubernetes-inventory.svelte";
    import RemoveMachineDialog from "$lib/components/clusters/remove-machine-dialog.svelte";
    import RetentionDialog from "$lib/components/clusters/retention-dialog.svelte";
    import ScrapeIntervalDialog from "$lib/components/clusters/scrape-interval-dialog.svelte";
    import StoredMetricsDialog from "$lib/components/clusters/stored-metrics-dialog.svelte";
    import MonitoringConnectionDialog from "$lib/components/clusters/monitoring-connection-dialog.svelte";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertAction,
        AlertDescription,
        AlertTitle,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import { Card, CardPanel } from "$lib/components/ui/card";
    import {
        Empty,
        EmptyContent,
        EmptyDescription,
        EmptyHeader,
        EmptyMedia,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { orpc, queryClient } from "$lib/api/orpc";
    import Activity from "phosphor-svelte/lib/PulseIcon";
    import ArrowLeft from "phosphor-svelte/lib/ArrowLeftIcon";
    import ChartLine from "phosphor-svelte/lib/ChartLineIcon";
    import Check from "phosphor-svelte/lib/CheckIcon";
    import CircleAlert from "phosphor-svelte/lib/WarningCircleIcon";
    import CircleCheck from "phosphor-svelte/lib/CheckCircleIcon";
    import Folder from "phosphor-svelte/lib/FolderIcon";
    import Cube from "phosphor-svelte/lib/CubeIcon";
    import Globe from "phosphor-svelte/lib/GlobeIcon";
    import Plug from "phosphor-svelte/lib/PlugIcon";
    import Server from "phosphor-svelte/lib/HardDrivesIcon";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import {
        parseAsString,
        useQueryState,
        useQueryStates,
    } from "nuqs-svelte";
    import { onDestroy } from "svelte";

    let mounted = true;

    let healthCheckResetTimer:
        | ReturnType<typeof setTimeout>
        | undefined;

    useHeaderActions(clusterActions);

    onDestroy(() => {
        mounted = false;
        clearTimeout(healthCheckResetTimer);
    });

    const clusterId = $derived(page.params.clusterId ?? "");

    const dialog = useQueryState(
        "dialog",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const clusterQuery = createQuery(() => {
        // Read here, not in `refetchInterval`, so opening the dialog starts the polling.
        const installOpen = dialog.current === "install-monitoring";

        return {
            ...orpc.cluster.getCluster.queryOptions({
                input: { clusterId },
                enabled: clusterId.length > 0,
            }),
            refetchInterval: (query) => {
                const status = query.state.data?.initializationStatus;

                // While the install dialog is open, until the applied components answer.
                const installing =
                    installOpen &&
                    query.state.data?.kubernetes?.capabilities
                        .observability === false;

                // Each check runs ~60 access reviews, so it asks less often.
                if (installing) return 5000;

                return ["queued", "running", "retrying"].includes(
                    status ?? "",
                )
                    ? 3000
                    : false;
            },
        };
    });

    const cluster = $derived(clusterQuery.data);

    const diagnostics = $derived(cluster?.diagnostics ?? null);

    const machines = $derived(diagnostics?.machines ?? []);

    const links = $derived(diagnostics?.links ?? []);

    const issues = $derived(diagnostics?.issues ?? []);

    // Kubernetes clusters have no sidecar: no machines, Caddy, domain or monitoring to show.
    const kubernetes = $derived(cluster?.kind === "kubernetes");

    const inventoryQuery = createQuery(() =>
        orpc.cluster.getKubernetesInventory.queryOptions({
            input: { clusterId },
            // Only once the API server answered, so an unreachable one isn't asked twice.
            enabled: kubernetes && diagnostics !== null,
        }),
    );

    const inventory = $derived(inventoryQuery.data);

    const notReadyNodes = $derived(
        inventory?.nodes?.filter((node) => !node.ready).length ?? 0,
    );

    const nodesHint = $derived.by(() => {
        if (!inventory) return "In the cluster";

        if (!inventory.nodes) return "The token can't list them";

        return notReadyNodes
            ? `${notReadyNodes} not ready`
            : "All ready";
    });

    const unreadable = $derived(
        inventory?.namespaces.filter(({ pods }) => !pods).length ?? 0,
    );

    const podsHint = $derived.by(() => {
        if (!inventory) return "In Clowder's namespaces";

        const { pending, failing } = inventory.pods;

        const stuck = [
            ...(unreadable
                ? [`${unreadable} namespaces unreadable`]
                : []),
            ...(failing ? [`${failing} failing`] : []),
            ...(pending ? [`${pending} pending`] : []),
        ];

        return stuck.join(", ") || "All running";
    });

    const kubernetesStats = $derived(
        cluster?.kubernetes
            ? [
                  {
                      label: "API server",
                      icon: Globe,
                      value: new URL(cluster.kubernetes.server).host,
                      hint: cluster.kubernetes.version,
                  },
                  {
                      label: "Nodes",
                      icon: Server,
                      value: String(inventory?.nodes?.length ?? "—"),
                      hint: nodesHint,
                      warning: notReadyNodes > 0,
                  },
                  {
                      label: "Pods",
                      icon: Cube,
                      value: inventory
                          ? String(
                                inventory.pods.running +
                                    inventory.pods.pending +
                                    inventory.pods.failing,
                            )
                          : "—",
                      hint: podsHint,
                      warning:
                          unreadable > 0 ||
                          (inventory?.pods.failing ?? 0) > 0,
                  },
                  {
                      label: "Projects",
                      icon: Folder,
                      value: String(cluster.projectCount),
                      hint: "Deployed to this cluster",
                  },
              ]
            : [],
    );

    const isHealthy = $derived(diagnostics?.status === "healthy");

    const statusLabel = $derived(
        diagnostics === null
            ? "Unavailable"
            : isHealthy
              ? "Healthy"
              : "Degraded",
    );

    const initializationStatus = $derived(
        cluster?.initializationStatus ?? "uninitialized",
    );

    const initializationInProgress = $derived(
        ["queued", "running", "retrying"].includes(
            initializationStatus,
        ),
    );

    const removal = useQueryStates(
        { dialog: parseAsString, machine: parseAsString },
        { shallow: true, scroll: false },
    );

    // Monitoring runs on Uncloud clusters only, so the URL can't open its dialog for Kubernetes.
    const canInitialize = $derived(
        clusterQuery.isSuccess &&
            !kubernetes &&
            cluster?.canInitialize === true &&
            initializationStatus === "uninitialized",
    );

    const canReinitialize = $derived(
        clusterQuery.isSuccess &&
            !kubernetes &&
            cluster?.canInitialize === true &&
            (initializationStatus === "failed" ||
                initializationStatus === "ready"),
    );

    const canViewMonitoring = $derived(
        clusterQuery.isSuccess &&
            cluster?.canInitialize === true &&
            initializationStatus !== "uninitialized",
    );

    const retryMutationState = createMutation(() =>
        orpc.cluster.retryInitialization.mutationOptions({
            onSuccess: async (data, variables) => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.cluster.getCluster.queryKey({
                        input: { clusterId: variables.clusterId },
                    }),
                });

                if (data?.deploymentId)
                    openDeployment(
                        data.deploymentId,
                        variables.clusterId,
                    );
            },
        }),
    );

    // The job runs in the background; the button only confirms it was queued.
    const healthCheckState = createMutation(() =>
        orpc.cluster.runHealthCheck.mutationOptions({
            onSuccess: () => {
                clearTimeout(healthCheckResetTimer);
                healthCheckResetTimer = setTimeout(
                    () => healthCheckState.reset(),
                    4_000,
                );
            },
        }),
    );

    const deleteMutationState = createMutation(() =>
        orpc.cluster.deleteCluster.mutationOptions({
            onSuccess: async () => {
                await Promise.all([
                    queryClient.invalidateQueries({
                        queryKey:
                            orpc.cluster.listClusters.queryKey(),
                    }),
                    queryClient.invalidateQueries({
                        queryKey: orpc.projects.key(),
                    }),
                ]);
                await goto("/clusters");
            },
        }),
    );

    const deleteErrorMessage = $derived(
        deleteMutationState.error
            ? deleteMutationState.error.message ||
                  "Unable to delete cluster."
            : "",
    );

    const retryErrorMessage = $derived(
        retryMutationState.error
            ? retryMutationState.error.message ||
                  "Unable to retry initialization."
            : "",
    );

    function openDialog(
        next:
            | "initialize"
            | "reinitialize"
            | "monitoring"
            | "retention"
            | "scrape-interval"
            | "stored-metrics"
            | "domain"
            | "remove-domain"
            | "add-machine"
            | "install-monitoring"
            | "import-workloads"
            | "sidecar"
            | "delete-cluster",
    ) {
        void dialog.set(next);
    }

    function retryInitialization() {
        if (!clusterId || retryMutationState.isPending) return;
        retryMutationState.mutate({ clusterId });
    }

    function openDeployment(
        deploymentId: string,
        originatingClusterId: string,
    ) {
        if (!mounted || clusterId !== originatingClusterId) return;
        void goto(`/deployments/${deploymentId}`);
    }
</script>

<svelte:head>
    <title>{cluster?.name ?? "Cluster"} / Clowder</title>
</svelte:head>

{#snippet clusterActions()}
    {#if cluster}
        <div class="flex flex-wrap items-center justify-end gap-2">
            {#if healthCheckState.isError}
                <span
                    class="text-sm text-destructive-foreground"
                    role="alert"
                >
                    {healthCheckState.error.message ||
                        "Unable to queue the health check."}
                </span>
            {/if}
            {#if !kubernetes}
                <Button
                    variant="outline"
                    size="sm"
                    loading={healthCheckState.isPending}
                    disabled={healthCheckState.isPending ||
                        healthCheckState.isSuccess}
                    onclick={() =>
                        healthCheckState.mutate({
                            clusterId: cluster.id,
                        })}
                    aria-label={healthCheckState.isSuccess
                        ? "Health check queued"
                        : "Run health check"}
                >
                    {#if healthCheckState.isSuccess}
                        <Check aria-hidden="true" />
                        <span class="max-sm:hidden">
                            Health check queued
                        </span>
                    {:else}
                        <Activity aria-hidden="true" />
                        <span class="max-sm:hidden">
                            Run health check
                        </span>
                    {/if}
                </Button>
            {/if}
            {#if cluster.canInitialize && !kubernetes && !cluster.settingUp}
                <Button
                    variant="outline"
                    size="sm"
                    onclick={() => openDialog("sidecar")}
                    aria-label="Edit sidecar"
                >
                    <Plug aria-hidden="true" />
                    <span class="max-sm:hidden">Sidecar</span>
                </Button>
            {/if}
            {#if !kubernetes}
                <Button
                    variant="outline"
                    size="sm"
                    href={`/observability?clusters=${cluster.id}`}
                    aria-label="Observability"
                >
                    <ChartLine aria-hidden="true" />
                    <span class="max-sm:hidden">Observability</span>
                </Button>
            {/if}
            {#if kubernetes && cluster.kubernetes?.capabilities.workloads}
                <Button
                    variant="outline"
                    size="sm"
                    onclick={() => openDialog("import-workloads")}
                >
                    Import
                    <span class="max-sm:hidden">workloads</span>
                </Button>
            {/if}
            {#if kubernetes}
                {#if cluster.canInitialize}
                    <Button
                        variant={cluster.kubernetes?.capabilities
                            .observability
                            ? "outline"
                            : "default"}
                        size="sm"
                        onclick={() =>
                            openDialog("install-monitoring")}
                    >
                        {#if cluster.kubernetes?.capabilities.observability}
                            Monitoring
                            <span class="max-sm:hidden">setup</span>
                        {:else}
                            Install
                            <span class="max-sm:hidden">
                                monitoring
                            </span>
                        {/if}
                    </Button>
                {/if}
            {:else if canInitialize}
                <Button
                    size="sm"
                    onclick={() => openDialog("initialize")}
                >
                    Initialize
                    <span class="max-sm:hidden">monitoring</span>
                </Button>
            {:else if cluster.canInitialize && initializationStatus === "failed"}
                <Button
                    size="sm"
                    loading={retryMutationState.isPending}
                    disabled={retryMutationState.isPending}
                    onclick={retryInitialization}
                >
                    Retry
                    <span class="max-sm:hidden">initialization</span>
                </Button>
            {:else if cluster.canInitialize && initializationStatus === "ready"}
                <Button
                    variant="outline"
                    size="sm"
                    onclick={() => openDialog("reinitialize")}
                >
                    Reinitialize
                </Button>
            {/if}
            <Badge
                size="lg"
                variant={diagnostics === null
                    ? "error"
                    : isHealthy
                      ? "success"
                      : "warning"}
            >
                {#if isHealthy}
                    <CircleCheck aria-hidden="true" />
                {:else}
                    <CircleAlert aria-hidden="true" />
                {/if}
                <span class="max-sm:sr-only">{statusLabel}</span>
            </Badge>
        </div>
    {/if}
{/snippet}

<div class="w-full space-y-6 pt-6">
    {#if clusterQuery.isPending}
        <Skeleton loading label="Loading cluster">
            <div class="space-y-6">
                <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                    {#each ["Health", "Machines", "Connections", "Deployments"] as label (label)}
                        <Card class="rounded-xl">
                            <CardPanel class="p-4">
                                <p
                                    class="text-xs text-muted-foreground"
                                >
                                    {label}
                                </p>
                                <p class="mt-3 text-lg font-semibold">
                                    Current status
                                </p>
                            </CardPanel>
                        </Card>
                    {/each}
                </div>
                <div
                    class="grid gap-6 xl:grid-cols-[minmax(0,1.2fr)_minmax(20rem,0.8fr)]"
                >
                    <Card class="min-h-80">
                        <CardPanel class="p-5">
                            <h2 class="font-semibold">
                                Connected machines
                            </h2>
                            <p
                                class="mt-2 text-sm text-muted-foreground"
                            >
                                Machine health and runtime details.
                            </p>
                        </CardPanel>
                    </Card>
                    <Card class="min-h-80">
                        <CardPanel class="p-5">
                            <h2 class="font-semibold">
                                Cluster connections
                            </h2>
                            <p
                                class="mt-2 text-sm text-muted-foreground"
                            >
                                Network and monitoring connections.
                            </p>
                        </CardPanel>
                    </Card>
                </div>
            </div>
        </Skeleton>
    {:else if clusterQuery.isError}
        <div class="space-y-4">
            <Alert variant="error">
                <AlertDescription>
                    Unable to load cluster: {clusterQuery.error
                        .message}
                </AlertDescription>
                <AlertAction>
                    <Button
                        size="sm"
                        variant="outline"
                        loading={clusterQuery.isFetching}
                        onclick={() => void clusterQuery.refetch()}
                    >
                        Retry
                    </Button>
                </AlertAction>
            </Alert>
            <Button variant="outline" size="sm" href="/clusters">
                <ArrowLeft class="size-4" aria-hidden="true" />
                Back to clusters
            </Button>
        </div>
    {:else if !cluster}
        <Empty framed>
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <Server aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>Cluster not found</EmptyTitle>
                <EmptyDescription>
                    It may have been deleted or belong to another
                    organization.
                </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
                <Button size="sm" href="/clusters">
                    <ArrowLeft class="size-4" aria-hidden="true" />
                    Back to clusters
                </Button>
            </EmptyContent>
        </Empty>
    {:else}
        {#if kubernetes}
            {#if kubernetesStats.length > 0}
                <ClusterStatStrip stats={kubernetesStats} />
            {/if}
            {#if diagnostics && issues.length > 0}
                <Alert variant="warning">
                    <CircleAlert aria-hidden="true" />
                    <AlertTitle>
                        The token is missing access
                    </AlertTitle>
                    <AlertDescription>
                        <ul
                            class="mt-2 space-y-1 text-sm text-muted-foreground"
                        >
                            {#each issues as issue (issue)}
                                <li>{issue}</li>
                            {/each}
                        </ul>
                    </AlertDescription>
                </Alert>
            {:else if !diagnostics}
                <Alert variant="error">
                    <CircleAlert aria-hidden="true" />
                    <AlertTitle>API server unreachable</AlertTitle>
                    <AlertDescription>
                        Clowder couldn't reach the cluster's API
                        server with its token.
                    </AlertDescription>
                    <AlertAction>
                        <Button
                            size="sm"
                            variant="outline"
                            loading={clusterQuery.isFetching}
                            onclick={() =>
                                void clusterQuery.refetch()}
                        >
                            Retry
                        </Button>
                    </AlertAction>
                </Alert>
            {/if}
            {#if cluster.kubernetes}
                <KubernetesCapabilitiesAlert
                    capabilities={cluster.kubernetes.capabilities}
                    missingOptional={cluster.kubernetes
                        .missingOptional}
                    distribution={cluster.kubernetes.distribution}
                    namespaces={cluster.kubernetes.namespaces}
                />
                <div
                    class="grid gap-6 not-has-[>*]:hidden lg:grid-cols-3"
                >
                    {#if cluster.kubernetes.namespaces}
                        <KubernetesNamespacesCard
                            clusterId={cluster.id}
                            bind:open={
                                () => dialog.current === "namespaces",
                                (open) =>
                                    void dialog.set(
                                        open ? "namespaces" : null,
                                    )
                            }
                        />
                    {/if}
                    {#if cluster.kubernetes.capabilities.gateways}
                        <KubernetesGatewayCard
                            clusterId={cluster.id}
                        />
                    {/if}
                </div>
                {#if inventory}
                    <KubernetesInventory
                        {inventory}
                        namespaces={cluster.kubernetes.namespaces}
                    />
                {:else if inventoryQuery.isError}
                    <Alert variant="error">
                        <CircleAlert aria-hidden="true" />
                        <AlertDescription>
                            Unable to load nodes and pods: {inventoryQuery
                                .error.message}
                        </AlertDescription>
                    </Alert>
                {:else if diagnostics}
                    <Skeleton loading label="Loading nodes and pods">
                        <Card class="min-h-48">
                            <CardPanel class="p-5">
                                <h2 class="font-semibold">Nodes</h2>
                                <p class="mt-2 text-sm">
                                    Node name and status
                                </p>
                            </CardPanel>
                        </Card>
                    </Skeleton>
                {/if}
            {/if}
        {:else if diagnostics}
            <ClusterSummaryStrip
                machineCount={machines.length}
                linkCount={links.length}
                issueCount={issues.length}
                versions={machines.some(
                    (machine) =>
                        !machine.daemonVersion ||
                        !machine.dockerVersion,
                )
                    ? "unknown"
                    : diagnostics.versionDrift
                      ? "drift"
                      : "aligned"}
            />

            {#if issues.length > 0}
                <Alert variant="warning">
                    <CircleAlert aria-hidden="true" />
                    <AlertTitle>
                        Diagnostics reported issues
                    </AlertTitle>
                    <AlertDescription>
                        <ul
                            class="mt-2 space-y-1 text-sm text-muted-foreground"
                        >
                            {#each issues as issue (issue)}
                                <li>{issue}</li>
                            {/each}
                        </ul>
                    </AlertDescription>
                </Alert>
            {/if}

            <ClusterMachinesTable
                {machines}
                onadd={cluster.canInitialize
                    ? () => openDialog("add-machine")
                    : undefined}
                onremove={cluster.canInitialize
                    ? (machine) =>
                          void removal.set({
                              dialog: "remove-machine",
                              machine: machine.id,
                          })
                    : undefined}
            />

            <!-- TODO: builders for Kubernetes clusters. -->
            <ClusterBuildersCard
                clusterId={cluster.id}
                {machines}
                canManage={cluster.canInitialize}
            />

            <!-- TODO: backups for Kubernetes clusters. -->
            <ClusterBackupsCard
                clusterId={cluster.id}
                canManage={cluster.canInitialize}
            />

            <!-- Connections are paths between machines, so a single machine has none to show. -->
            {#if machines.length > 1}
                <ClusterConnectionsMatrix {machines} {links} />
            {/if}

            <div class="grid gap-6 lg:grid-cols-3">
                <ClusterMonitoringCard
                    {cluster}
                    {canViewMonitoring}
                    retryPending={retryMutationState.isPending}
                    retryError={retryErrorMessage}
                    onretry={retryInitialization}
                    onopendialog={openDialog}
                />

                <ClusterCaddyCard clusterId={cluster.id} />

                <ClusterDomainCard
                    clusterId={cluster.id}
                    onopendialog={openDialog}
                />
            </div>
        {:else}
            <Alert variant="error">
                <CircleAlert aria-hidden="true" />
                <AlertTitle>Diagnostics unavailable</AlertTitle>
                <AlertDescription>
                    {cluster.diagnosticsError ??
                        "The cluster record is available, but its sidecar did not return diagnostics."}
                </AlertDescription>
                <AlertAction>
                    {#if cluster.canInitialize && !cluster.settingUp}
                        <Button
                            size="sm"
                            variant="outline"
                            onclick={() => openDialog("sidecar")}
                        >
                            Edit sidecar
                        </Button>
                    {/if}
                    <Button
                        size="sm"
                        variant="outline"
                        loading={clusterQuery.isFetching}
                        onclick={() => void clusterQuery.refetch()}
                    >
                        Retry
                    </Button>
                    {#if cluster.canInitialize}
                        <Button
                            size="sm"
                            variant="destructive"
                            onclick={() => {
                                deleteMutationState.reset();
                                openDialog("delete-cluster");
                            }}
                        >
                            Delete cluster
                        </Button>
                    {/if}
                </AlertAction>
            </Alert>
        {/if}
    {/if}
</div>

<InitializeClusterDialog
    bind:open={
        () =>
            (dialog.current === "initialize" && canInitialize) ||
            (dialog.current === "reinitialize" && canReinitialize),
        (open) => {
            if (
                mounted &&
                !open &&
                (dialog.current === "initialize" ||
                    dialog.current === "reinitialize")
            ) {
                void dialog.set(null);
            }
        }
    }
    {clusterId}
    mode={dialog.current === "reinitialize"
        ? "reinitialize"
        : "initialize"}
    onInitialized={openDeployment}
/>
{#if kubernetes}
    <ImportWorkloadsDialog
        bind:open={
            () => dialog.current === "import-workloads",
            (open) => {
                if (!open && dialog.current === "import-workloads")
                    void dialog.set(null);
            }
        }
        {clusterId}
        namespaces={cluster?.kubernetes?.namespaces ?? null}
    />
    <KubernetesMonitoringDialog
        bind:open={
            () =>
                dialog.current === "install-monitoring" &&
                cluster?.canInitialize === true,
            (open) => {
                if (
                    !open &&
                    dialog.current === "install-monitoring"
                ) {
                    void dialog.set(null);
                    // Checks the cluster again, so components applied meanwhile show up.
                    void clusterQuery.refetch();
                }
            }
        }
        {clusterId}
    />
{/if}
{#if cluster?.canInitialize && !kubernetes}
    <ClusterDomainDialog {clusterId} />
    <AddMachineDialog {clusterId} />
    <RemoveMachineDialog {clusterId} {machines} />
{/if}
{#if cluster?.canInitialize && !kubernetes && !cluster.settingUp}
    <EditSidecarDialog {clusterId} currentUrl={cluster.sidecarUrl} />
{/if}
<MonitoringConnectionDialog
    bind:open={
        () => dialog.current === "monitoring" && canViewMonitoring,
        (open) => {
            if (!open && dialog.current === "monitoring") {
                void dialog.set(null);
            }
        }
    }
    {clusterId}
/>
{#if cluster?.canInitialize && cluster.retentionDays !== null}
    <RetentionDialog
        bind:open={
            () => dialog.current === "retention",
            (open) => {
                if (!open && dialog.current === "retention") {
                    void dialog.set(null);
                }
            }
        }
        {clusterId}
        currentDays={cluster.retentionDays}
    />
{/if}
{#if cluster?.canInitialize && cluster.scrapeIntervalSeconds !== null}
    <ScrapeIntervalDialog
        bind:open={
            () => dialog.current === "scrape-interval",
            (open) => {
                if (!open && dialog.current === "scrape-interval") {
                    void dialog.set(null);
                }
            }
        }
        {clusterId}
        current={cluster.scrapeIntervalSeconds}
    />
{/if}
{#if cluster?.canInitialize && cluster.storedMetrics !== null}
    <StoredMetricsDialog
        bind:open={
            () => dialog.current === "stored-metrics",
            (open) => {
                if (!open && dialog.current === "stored-metrics") {
                    void dialog.set(null);
                }
            }
        }
        {clusterId}
        current={cluster.storedMetrics}
    />
{/if}
{#if cluster?.canInitialize}
    <ConfirmDialog
        bind:open={
            () => dialog.current === "delete-cluster",
            (open) => {
                if (!open && dialog.current === "delete-cluster") {
                    void dialog.set(null);
                }
            }
        }
        title="Delete cluster?"
        description={`"${cluster.name}" will be permanently deleted, along with its projects. This action cannot be undone.`}
        confirmLabel="Delete"
        pending={deleteMutationState.isPending}
        error={deleteErrorMessage}
        onconfirm={() =>
            deleteMutationState.mutate({ clusterId: cluster.id })}
    />
{/if}
