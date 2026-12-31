<script lang="ts">
    import { goto } from "$app/navigation";
    import { page } from "$app/state";
    import ClusterOverview from "$lib/components/clusters/cluster-overview.svelte";
    import ClusterProjectsTable from "$lib/components/clusters/cluster-projects-table.svelte";
    import KubernetesOverview from "$lib/components/clusters/kubernetes-overview.svelte";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import LazyView from "$lib/components/shared/lazy-view.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertAction,
        AlertDescription,
        AlertTitle,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import { Card, CardPanel } from "$lib/components/ui/card";
    import {
        Empty,
        EmptyContent,
        EmptyDescription,
        EmptyHeader,
        EmptyMedia,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuSeparator,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { toastManager } from "$lib/components/ui/toast";
    import { orpc, queryClient } from "$lib/api/orpc";
    import Activity from "$lib/lunicons/ActivityIcon.svelte";
    import ArrowLeft from "$lib/lunicons/ArrowLeftIcon.svelte";
    import ArrowsClockwise from "$lib/lunicons/Refresh2Icon.svelte";
    import ChartLine from "$lib/lunicons/LineChartIcon.svelte";
    import CircleAlert from "$lib/lunicons/AlertCircleIcon.svelte";
    import DownloadSimple from "$lib/lunicons/DownloadIcon.svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Plug from "$lib/lunicons/PlugIcon.svelte";
    import Server from "$lib/lunicons/ServerIcon.svelte";
    import Trash from "$lib/lunicons/TrashIcon.svelte";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import {
        parseAsString,
        parseAsStringLiteral,
        useQueryState,
    } from "nuqs-svelte";
    import { watch } from "runed";
    import { onDestroy } from "svelte";

    let mounted = true;

    useHeaderActions(clusterActions);

    onDestroy(() => {
        mounted = false;
    });

    const clusterId = $derived(page.params.clusterId ?? "");

    const dialog = useQueryState(
        "dialog",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const allTabs = ["overview", "backups", "settings"] as const;

    const tab = useQueryState(
        "tab",
        parseAsStringLiteral(allTabs).withOptions({
            history: "push",
            shallow: true,
            scroll: false,
        }),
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

    // Kubernetes clusters have no sidecar: no machines, Caddy, domain, backups or monitoring stack.
    const kubernetes = $derived(cluster?.kind === "kubernetes");

    const tabs = $derived([
        { id: "overview", label: "Overview" } as const,
        // TODO: backups for Kubernetes clusters.
        ...(kubernetes
            ? []
            : [{ id: "backups", label: "Backups" } as const]),
        { id: "settings", label: "Settings" } as const,
    ]);

    const active = $derived(
        tabs.find(({ id }) => id === tab.current)?.id ?? "overview",
    );

    let tabList = $state<HTMLElement>();

    // A link further down the overview opens a tab at its top.
    watch(
        () => active,
        () => tabList?.scrollIntoView({ block: "nearest" }),
        { lazy: true },
    );

    const backupsQuery = createQuery(() =>
        orpc.backups.list.queryOptions({
            input: { clusterId },
            enabled: cluster?.kind === "uncloud",
        }),
    );

    const failingBackups = $derived(
        (backupsQuery.data?.volumes ?? []).filter(
            ({ backup }) => backup?.problem,
        ).length +
            (backupsQuery.data?.buckets ?? []).filter(
                ({ status }) => status === "failed",
            ).length,
    );

    const initializationStatus = $derived(
        cluster?.initializationStatus ?? "uninitialized",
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

    const canEditSidecar = $derived(
        cluster?.canInitialize === true &&
            !kubernetes &&
            !cluster.settingUp,
    );

    const canImport = $derived(
        kubernetes &&
            cluster?.kubernetes?.capabilities.workloads === true,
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

    // The job runs in the background, so all there is to say is that it was queued.
    const healthCheckState = createMutation(() =>
        orpc.cluster.runHealthCheck.mutationOptions({
            onSuccess: () =>
                toastManager.add({
                    type: "success",
                    title: "Health check queued",
                }),
            onError: (error) =>
                toastManager.add({
                    type: "error",
                    title: "Unable to queue the health check",
                    description: error.message,
                }),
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
            | "install-monitoring"
            | "import-workloads"
            | "sidecar"
            | "delete-cluster",
    ) {
        void dialog.set(next);
    }

    function askDelete() {
        deleteMutationState.reset();
        openDialog("delete-cluster");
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
        {#if !kubernetes || canImport || cluster.canInitialize}
            <Menu>
                <MenuTrigger
                    class={buttonVariants({
                        variant: "outline",
                        size: "icon-sm",
                    })}
                    aria-label="Cluster actions"
                >
                    <Ellipsis aria-hidden="true" />
                </MenuTrigger>
                <MenuPopup align="end">
                    {#if !kubernetes}
                        <MenuItem
                            disabled={healthCheckState.isPending}
                            onclick={() =>
                                healthCheckState.mutate({
                                    clusterId: cluster.id,
                                })}
                        >
                            <Activity aria-hidden="true" />
                            Run health check
                        </MenuItem>
                    {/if}
                    {#if canImport}
                        <MenuItem
                            onclick={() =>
                                openDialog("import-workloads")}
                        >
                            <DownloadSimple aria-hidden="true" />
                            Import workloads
                        </MenuItem>
                    {/if}
                    {#if canEditSidecar}
                        <MenuItem
                            onclick={() => openDialog("sidecar")}
                        >
                            <Plug aria-hidden="true" />
                            Edit sidecar
                        </MenuItem>
                    {/if}
                    {#if canInitialize || canReinitialize}
                        <MenuItem
                            onclick={() =>
                                openDialog(
                                    canInitialize
                                        ? "initialize"
                                        : "reinitialize",
                                )}
                        >
                            <ArrowsClockwise aria-hidden="true" />
                            {canInitialize
                                ? "Initialize"
                                : "Reinitialize"} monitoring
                        </MenuItem>
                    {/if}
                    {#if kubernetes && cluster.canInitialize}
                        <MenuItem
                            onclick={() =>
                                openDialog("install-monitoring")}
                        >
                            <ArrowsClockwise aria-hidden="true" />
                            {cluster.kubernetes?.capabilities
                                .observability
                                ? "Monitoring setup"
                                : "Install monitoring"}
                        </MenuItem>
                    {/if}
                    {#if cluster.canInitialize}
                        <MenuSeparator />
                        <MenuItem
                            variant="destructive"
                            onclick={askDelete}
                        >
                            <Trash aria-hidden="true" />
                            Delete cluster
                        </MenuItem>
                    {/if}
                </MenuPopup>
            </Menu>
        {/if}
    {/if}
{/snippet}

{#snippet unreachable(
    title: string,
    description: string,
    canEdit: boolean,
)}
    <Alert variant="error">
        <CircleAlert aria-hidden="true" />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>{description}</AlertDescription>
        <AlertAction>
            {#if canEdit}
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
        </AlertAction>
    </Alert>
{/snippet}

{#snippet tabSkeleton()}
    <Skeleton loading label="Loading section">
        <Card class="min-h-60">
            <CardPanel class="p-5">
                <h2 class="font-semibold">Section</h2>
            </CardPanel>
        </Card>
    </Skeleton>
{/snippet}

<div class="w-full pt-4">
    {#if clusterQuery.isPending}
        <Skeleton loading label="Loading cluster">
            <p class="mb-4 pb-3 text-base">Overview</p>
            <div
                class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_19rem]"
            >
                <Card class="min-h-96">
                    <CardPanel class="p-5">
                        <h2 class="font-semibold">Machines</h2>
                        <p class="mt-2 text-sm">
                            Name, CPU, memory and disk
                        </p>
                    </CardPanel>
                </Card>
                <Card class="min-h-96">
                    <CardPanel class="p-5">
                        <h2 class="font-semibold">Cluster</h2>
                        <p class="mt-2 text-sm">Services</p>
                    </CardPanel>
                </Card>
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
        <div
            bind:this={tabList}
            class="no-scrollbar mb-4 flex scroll-mt-4 gap-8 overflow-x-auto border-b"
            role="tablist"
            aria-label="{cluster.name} sections"
        >
            {#each tabs as { id, label } (id)}
                <button
                    type="button"
                    role="tab"
                    aria-selected={active === id}
                    class={[
                        "relative flex shrink-0 items-center gap-2 pb-3 text-base transition-colors",
                        active === id
                            ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-foreground"
                            : "text-muted-foreground hover:text-foreground",
                    ]}
                    onclick={() =>
                        void tab.set(id === "overview" ? null : id)}
                >
                    {label}
                    {#if id === "backups" && failingBackups}
                        <Badge
                            variant="error"
                            aria-label="{failingBackups} failing"
                        >
                            {failingBackups}
                        </Badge>
                    {/if}
                </button>
            {/each}
        </div>

        <!-- Each tab mounts only while visible; the overview polls metrics. -->
        <div role="tabpanel" class="space-y-4">
            {#if active === "backups"}
                <LazyView
                    load={() =>
                        import("$lib/components/backups/cluster-backups-card.svelte")}
                    pending={tabSkeleton}
                >
                    {#snippet children(ClusterBackupsCard)}
                        <ClusterBackupsCard
                            clusterId={cluster.id}
                            canManage={cluster.canInitialize}
                        />
                    {/snippet}
                </LazyView>
            {:else if active === "settings"}
                <LazyView
                    load={() =>
                        import("$lib/components/clusters/cluster-settings.svelte")}
                    pending={tabSkeleton}
                >
                    {#snippet children(ClusterSettings)}
                        <ClusterSettings
                            {cluster}
                            {canViewMonitoring}
                            {canEditSidecar}
                            retryPending={retryMutationState.isPending}
                            retryError={retryErrorMessage}
                            onretry={retryInitialization}
                            onopendialog={openDialog}
                        />
                    {/snippet}
                </LazyView>
                {#if cluster.canInitialize}
                    <Frame>
                        <FramePanel
                            class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
                        >
                            <div class="min-w-0">
                                <h2 class="font-medium">
                                    Delete cluster
                                </h2>
                                <p class="text-muted-foreground">
                                    Clowder forgets it and its
                                    projects. Its services keep
                                    running.
                                </p>
                            </div>
                            <Button
                                variant="destructive-outline"
                                size="sm"
                                onclick={askDelete}
                            >
                                Delete cluster
                            </Button>
                        </FramePanel>
                    </Frame>
                {/if}
            {:else if cluster.kubernetes}
                <KubernetesOverview
                    {cluster}
                    kubernetes={cluster.kubernetes}
                />
            {:else if kubernetes}
                {@render unreachable(
                    "API server unreachable",
                    "Clowder couldn't reach the cluster's API server with its token.",
                    false,
                )}
            {:else if diagnostics}
                <ClusterOverview {cluster} {diagnostics} />
            {:else}
                {@render unreachable(
                    "Diagnostics unavailable",
                    cluster.diagnosticsError ??
                        "The sidecar didn't report the cluster's state. Check its URL and token, then try again.",
                    canEditSidecar,
                )}
                <ClusterProjectsTable
                    clusterId={cluster.id}
                    services={null}
                    pending={false}
                />
            {/if}
        </div>
    {/if}
</div>

<LazyView
    when={dialog.current === "initialize" ||
        dialog.current === "reinitialize"}
    load={() =>
        import("$lib/components/clusters/initialize-cluster-dialog.svelte")}
>
    {#snippet children(InitializeClusterDialog)}
        <InitializeClusterDialog
            bind:open={
                () =>
                    (dialog.current === "initialize" &&
                        canInitialize) ||
                    (dialog.current === "reinitialize" &&
                        canReinitialize),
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
    {/snippet}
</LazyView>
{#if kubernetes}
    <LazyView
        when={dialog.current === "import-workloads"}
        load={() =>
            import("$lib/components/clusters/import-workloads-dialog.svelte")}
    >
        {#snippet children(ImportWorkloadsDialog)}
            <ImportWorkloadsDialog
                bind:open={
                    () => dialog.current === "import-workloads",
                    (open) => {
                        if (
                            !open &&
                            dialog.current === "import-workloads"
                        )
                            void dialog.set(null);
                    }
                }
                {clusterId}
                namespaces={cluster?.kubernetes?.namespaces ?? null}
            />
        {/snippet}
    </LazyView>
    <LazyView
        when={dialog.current === "install-monitoring"}
        load={() =>
            import("$lib/components/clusters/kubernetes-monitoring-dialog.svelte")}
    >
        {#snippet children(KubernetesMonitoringDialog)}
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
        {/snippet}
    </LazyView>
{/if}
{#if cluster?.canInitialize && !kubernetes}
    <LazyView
        when={dialog.current === "domain" ||
            dialog.current === "release-domain" ||
            dialog.current === "remove-domain"}
        load={() =>
            import("$lib/components/clusters/cluster-domain-dialog.svelte")}
    >
        {#snippet children(ClusterDomainDialog)}
            <ClusterDomainDialog {clusterId} />
        {/snippet}
    </LazyView>
    <LazyView
        when={dialog.current === "add-machine" ||
            dialog.current === "discard-machine"}
        load={() =>
            import("$lib/components/clusters/add-machine-dialog.svelte")}
    >
        {#snippet children(AddMachineDialog)}
            <AddMachineDialog {clusterId} />
        {/snippet}
    </LazyView>
    <LazyView
        when={dialog.current === "remove-machine"}
        load={() =>
            import("$lib/components/clusters/remove-machine-dialog.svelte")}
    >
        {#snippet children(RemoveMachineDialog)}
            <RemoveMachineDialog {clusterId} {machines} />
        {/snippet}
    </LazyView>
    <LazyView
        when={dialog.current === "update-uncloud"}
        load={() =>
            import("$lib/components/clusters/update-uncloud-dialog.svelte")}
    >
        {#snippet children(UpdateUncloudDialog)}
            <UpdateUncloudDialog {clusterId} />
        {/snippet}
    </LazyView>
{/if}
{#if cluster && canEditSidecar}
    <LazyView
        when={dialog.current === "sidecar"}
        load={() =>
            import("$lib/components/clusters/edit-sidecar-dialog.svelte")}
    >
        {#snippet children(EditSidecarDialog)}
            <EditSidecarDialog
                {clusterId}
                currentUrl={cluster.sidecarUrl}
            />
        {/snippet}
    </LazyView>
{/if}
<LazyView
    when={dialog.current === "monitoring"}
    load={() =>
        import("$lib/components/clusters/monitoring-connection-dialog.svelte")}
>
    {#snippet children(MonitoringConnectionDialog)}
        <MonitoringConnectionDialog
            bind:open={
                () =>
                    dialog.current === "monitoring" &&
                    canViewMonitoring,
                (open) => {
                    if (!open && dialog.current === "monitoring") {
                        void dialog.set(null);
                    }
                }
            }
            {clusterId}
        />
    {/snippet}
</LazyView>
{#if cluster?.canInitialize && cluster.retentionDays !== null}
    {@const currentDays = cluster.retentionDays}
    <LazyView
        when={dialog.current === "retention"}
        load={() =>
            import("$lib/components/clusters/retention-dialog.svelte")}
    >
        {#snippet children(RetentionDialog)}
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
                {currentDays}
            />
        {/snippet}
    </LazyView>
{/if}
{#if cluster?.canInitialize && cluster.scrapeIntervalSeconds !== null}
    {@const current = cluster.scrapeIntervalSeconds}
    <LazyView
        when={dialog.current === "scrape-interval"}
        load={() =>
            import("$lib/components/clusters/scrape-interval-dialog.svelte")}
    >
        {#snippet children(ScrapeIntervalDialog)}
            <ScrapeIntervalDialog
                bind:open={
                    () => dialog.current === "scrape-interval",
                    (open) => {
                        if (
                            !open &&
                            dialog.current === "scrape-interval"
                        ) {
                            void dialog.set(null);
                        }
                    }
                }
                {clusterId}
                {current}
            />
        {/snippet}
    </LazyView>
{/if}
{#if cluster?.canInitialize && cluster.storedMetrics !== null}
    {@const current = cluster.storedMetrics}
    <LazyView
        when={dialog.current === "stored-metrics"}
        load={() =>
            import("$lib/components/clusters/stored-metrics-dialog.svelte")}
    >
        {#snippet children(StoredMetricsDialog)}
            <StoredMetricsDialog
                bind:open={
                    () => dialog.current === "stored-metrics",
                    (open) => {
                        if (
                            !open &&
                            dialog.current === "stored-metrics"
                        ) {
                            void dialog.set(null);
                        }
                    }
                }
                {clusterId}
                {current}
            />
        {/snippet}
    </LazyView>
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
        title={`Delete ${cluster.name}?`}
        description={"Clowder forgets this cluster and its projects. Services keep running on its machines, but you can't manage them from here anymore. This can't be undone."}
        confirmLabel="Delete cluster"
        pending={deleteMutationState.isPending}
        error={deleteErrorMessage}
        onconfirm={() =>
            deleteMutationState.mutate({ clusterId: cluster.id })}
    />
{/if}
