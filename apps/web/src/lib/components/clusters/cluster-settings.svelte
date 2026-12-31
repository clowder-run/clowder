<script lang="ts">
    import type { AppRouterClient } from "@clowder/api/routers/index";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import ClusterBuildersCard from "./cluster-builders-card.svelte";
    import ClusterCaddyCard from "./cluster-caddy-card.svelte";
    import ClusterConnectionCard from "./cluster-connection-card.svelte";
    import ClusterDomainCard from "./cluster-domain-card.svelte";
    import ClusterMonitoringCard from "./cluster-monitoring-card.svelte";
    import KubernetesCapabilitiesAlert from "./kubernetes-capabilities-alert.svelte";
    import KubernetesGatewayCard from "./kubernetes-gateway-card.svelte";
    import KubernetesNamespacesCard from "./kubernetes-namespaces-card.svelte";

    let {
        cluster,
        canViewMonitoring,
        canEditSidecar,
        retryPending,
        retryError,
        onretry,
        onopendialog,
    }: {
        cluster: Awaited<
            ReturnType<AppRouterClient["cluster"]["getCluster"]>
        >;
        canViewMonitoring: boolean;
        canEditSidecar: boolean;
        retryPending: boolean;
        retryError: string;
        onretry: () => void;
        onopendialog: (
            dialog:
                | "monitoring"
                | "retention"
                | "scrape-interval"
                | "stored-metrics"
                | "initialize"
                | "reinitialize"
                | "domain"
                | "remove-domain"
                | "sidecar",
        ) => void;
    } = $props();

    const dialog = useQueryState(
        "dialog",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const kubernetes = $derived(cluster.kind === "kubernetes");

    const diagnostics = $derived(cluster.diagnostics ?? null);

    const machines = $derived(diagnostics?.machines ?? []);
</script>

{#if cluster.kubernetes}
    <KubernetesCapabilitiesAlert
        capabilities={cluster.kubernetes.capabilities}
        missingOptional={cluster.kubernetes.missingOptional}
        distribution={cluster.kubernetes.distribution}
        namespaces={cluster.kubernetes.namespaces}
    />
{/if}
<div class="grid gap-4 not-has-[>*]:hidden lg:grid-cols-2">
    {#if cluster.kubernetes}
        {#if cluster.kubernetes.namespaces}
            <KubernetesNamespacesCard
                clusterId={cluster.id}
                bind:open={
                    () => dialog.current === "namespaces",
                    (open) =>
                        void dialog.set(open ? "namespaces" : null)
                }
            />
        {/if}
        {#if cluster.kubernetes.capabilities.gateways}
            <KubernetesGatewayCard clusterId={cluster.id} />
        {/if}
    {:else if !kubernetes}
        {#if diagnostics}
            <ClusterDomainCard
                clusterId={cluster.id}
                {onopendialog}
            />
            <ClusterCaddyCard clusterId={cluster.id} />
        {/if}
        <ClusterMonitoringCard
            {cluster}
            {canViewMonitoring}
            {retryPending}
            {retryError}
            {onretry}
            {onopendialog}
        />
        <ClusterConnectionCard
            sidecarUrl={cluster.sidecarUrl}
            through={machines.find(({ connected }) => connected)
                ?.name}
            createdAt={cluster.createdAt}
            reachable={diagnostics !== null}
            onedit={canEditSidecar
                ? () => onopendialog("sidecar")
                : undefined}
        />
    {/if}
</div>
{#if !kubernetes && diagnostics}
    <!-- TODO: builders for Kubernetes clusters. -->
    <ClusterBuildersCard
        clusterId={cluster.id}
        {machines}
        canManage={cluster.canInitialize}
    />
{/if}
