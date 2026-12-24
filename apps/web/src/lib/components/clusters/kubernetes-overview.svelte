<!-- A Kubernetes cluster at a glance: what's wrong, its nodes and the pods of its projects. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Card, CardPanel } from "$lib/components/ui/card";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import CircleAlert from "phosphor-svelte/lib/WarningCircleIcon";
    import { createQuery } from "@tanstack/svelte-query";
    import type { AppRouterClient } from "@clowder/api/routers/index";
    import AttentionList, {
        type AttentionItem,
    } from "$lib/components/shared/attention-list.svelte";
    import SummaryCard, {
        type SummaryRow,
    } from "$lib/components/shared/summary-card.svelte";
    import { worstFirst } from "./attention";
    import { missingFeatures } from "./kubernetes-capabilities-alert.svelte";
    import KubernetesInventory from "./kubernetes-inventory.svelte";

    type Cluster = NonNullable<
        Awaited<ReturnType<AppRouterClient["cluster"]["getCluster"]>>
    >;

    let {
        cluster,
        kubernetes,
    }: {
        cluster: Cluster;
        kubernetes: NonNullable<Cluster["kubernetes"]>;
    } = $props();

    const inventoryQuery = createQuery(() =>
        orpc.cluster.getKubernetesInventory.queryOptions({
            input: { clusterId: cluster.id },
        }),
    );

    const inventory = $derived(inventoryQuery.data);

    const notReady = $derived(
        inventory?.nodes?.filter((node) => !node.ready) ?? [],
    );

    const missing = $derived(cluster.diagnostics?.issues ?? []);

    // Monitoring has its own item, with the way to install it.
    const off = $derived(
        missingFeatures(kubernetes.capabilities).filter(
            (feature) =>
                !feature.capabilities.includes("observability"),
        ),
    );

    const problems = $derived.by(() => {
        const items: AttentionItem[] = [];

        if (missing.length)
            items.push({
                level: "warning",
                title: "The token is missing access",
                detail: missing.join(" "),
            });

        if (notReady.length)
            items.push({
                level: "error",
                title: `${new Intl.ListFormat("en").format(notReady.map(({ name }) => name))} ${notReady.length === 1 ? "isn't" : "aren't"} ready`,
            });

        if (!kubernetes.capabilities.observability)
            items.push({
                level: "info",
                title: "Monitoring isn't installed",
                detail: "It records metrics and logs",
                action: cluster.canInitialize
                    ? {
                          label: "Install monitoring",
                          href: "?dialog=install-monitoring",
                      }
                    : undefined,
            });

        if (off.length)
            items.push({
                level: "info",
                title: "Some features are off",
                detail: off.map(({ name }) => name).join(", "),
                action: {
                    label: "Open settings",
                    href: "?tab=settings",
                },
            });

        return worstFirst(items);
    });

    const pods = $derived.by(
        (): Pick<SummaryRow, "value" | "variant"> => {
            if (!inventory)
                return inventoryQuery.isError
                    ? { value: "Unavailable", variant: "secondary" }
                    : { value: undefined };

            const { running, pending, failing } = inventory.pods;

            if (failing)
                return {
                    value: `${failing} failing`,
                    variant: "error",
                };

            return pending
                ? { value: `${pending} pending`, variant: "warning" }
                : { value: `${running} running`, variant: "success" };
        },
    );

    const summary = $derived<SummaryRow[]>([
        {
            label: "API server",
            value: new URL(kubernetes.server).host,
            mono: true,
        },
        { label: "Version", value: kubernetes.version },
        {
            label: "Monitoring",
            value: kubernetes.capabilities.observability
                ? "Installed"
                : "Not installed",
            variant: kubernetes.capabilities.observability
                ? "success"
                : "secondary",
        },
        { label: "Pods", ...pods },
        { label: "Projects", value: String(cluster.projectCount) },
    ]);
</script>

<div class="@container">
    <div
        class="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_19rem]"
    >
        <!-- Beside the rail on a small laptop the tables have little room, so their cells are tighter. -->
        <div class="min-w-0 space-y-4 @max-5xl:[&_:is(td,th)]:px-3">
            <AttentionList items={problems} />
            {#if inventory}
                <KubernetesInventory
                    {inventory}
                    namespaces={kubernetes.namespaces}
                />
            {:else if inventoryQuery.isError}
                <Alert variant="error">
                    <CircleAlert aria-hidden="true" />
                    <AlertDescription>
                        Unable to load nodes and pods: {inventoryQuery
                            .error.message}
                    </AlertDescription>
                </Alert>
            {:else}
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
        </div>
        <div class="min-w-0">
            <SummaryCard title="Cluster" rows={summary} />
        </div>
    </div>
</div>
