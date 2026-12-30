<!-- An Uncloud cluster at a glance: what's wrong, its machines, what runs on them and how they're linked. -->
<script lang="ts">
    import { clusterServiceHref } from "$lib/api/hrefs";
    import { orpc } from "$lib/api/orpc";
    import AttentionList from "$lib/components/shared/attention-list.svelte";
    import SummaryCard, {
        type SummaryRow,
    } from "$lib/components/shared/summary-card.svelte";
    import { isActiveDeploymentStatus } from "$lib/deployments/status";
    import { createQuery } from "@tanstack/svelte-query";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import type { AppRouterClient } from "@clowder/api/routers/index";
    import {
        clusterProblems,
        monitoringNotice,
        updateNotice,
    } from "./attention";
    import ClusterLatency from "./cluster-latency.svelte";
    import ClusterMachinesTable from "./cluster-machines-table.svelte";
    import { monitoringStatus } from "./cluster-monitoring-card.svelte";
    import ClusterProjectsTable from "./cluster-projects-table.svelte";
    import { useClusterUsage } from "./cluster-usage.svelte";
    import MachineDetailsDialog from "./machine-details-dialog.svelte";
    import MachineDiskDialog from "./machine-disk-dialog.svelte";

    type Cluster = NonNullable<
        Awaited<ReturnType<AppRouterClient["cluster"]["getCluster"]>>
    >;

    let {
        cluster,
        diagnostics,
    }: {
        cluster: Cluster;
        diagnostics: NonNullable<Cluster["diagnostics"]>;
    } = $props();

    const view = useQueryStates(
        { dialog: parseAsString, machine: parseAsString },
        { shallow: true, scroll: false },
    );

    const now = Date.now();

    const input = $derived({ clusterId: cluster.id });

    const machines = $derived(diagnostics.machines);

    const monitoring = $derived(
        cluster.initializationStatus ?? "uninitialized",
    );

    const monitored = $derived(cluster.initializedAt !== null);

    const usage = useClusterUsage(() => ({
        id: cluster.id,
        name: cluster.name,
        machines,
        monitored,
    }));

    const polling = { refetchInterval: 60_000 };

    const infoQuery = createQuery(() =>
        orpc.cluster.listMachines.queryOptions({ input }),
    );

    const domainQuery = createQuery(() =>
        orpc.cluster.getDomain.queryOptions({ input }),
    );

    const caddyQuery = createQuery(() =>
        orpc.cluster.getCaddy.queryOptions({ input, ...polling }),
    );

    const buildersQuery = createQuery(() =>
        orpc.cluster.listBuilders.queryOptions({ input, ...polling }),
    );

    const backupsQuery = createQuery(() =>
        orpc.backups.list.queryOptions({ input, ...polling }),
    );

    const info = $derived(
        infoQuery.isPending
            ? undefined
            : new Map(
                  (infoQuery.data ?? []).map((item) => [
                      item.id,
                      item,
                  ]),
              ),
    );

    const problems = $derived.by(() => {
        const notice = monitoringNotice(
            monitoring,
            cluster.initializationError,
            cluster.canInitialize,
        );

        const update = updateNotice(machines, cluster.canInitialize);

        return clusterProblems({
            clusterId: cluster.id,
            machines,
            issues: diagnostics.issues,
            usage: usage.machines,
            backups: backupsQuery.data,
            caddy: caddyQuery.data,
            notices: [
                ...(notice ? [notice] : []),
                ...(update ? [update] : []),
                ...(usage.unreachable && cluster.monitoringResourceId
                    ? [
                          {
                              level: "warning" as const,
                              title: "Usage can't be read",
                              detail: "The monitoring services don't answer",
                              action: {
                                  label: "Open monitoring",
                                  href: clusterServiceHref(
                                      cluster.id,
                                      cluster.monitoringResourceId,
                                  ),
                              },
                          },
                      ]
                    : []),
            ],
            now,
        });
    });

    /** What a row says once its query failed; the tab it opens says why. */
    const unavailable = {
        value: "Unavailable",
        variant: "secondary",
    } as const;

    type State = Pick<SummaryRow, "value" | "variant">;

    const ingress = $derived.by((): State => {
        const caddy = caddyQuery.data;

        if (!caddy)
            return caddyQuery.isError
                ? unavailable
                : { value: undefined };

        if (caddy.activeDeploymentId)
            return { value: "Deploying", variant: "info" };

        if (!caddy.deployed)
            return { value: "Not deployed", variant: "secondary" };

        return caddy.reconciliationErrors.length
            ? { value: "Config rejected", variant: "warning" }
            : { value: "Running", variant: "success" };
    });

    const builders = $derived.by((): State => {
        const list = buildersQuery.data;

        if (!list)
            return buildersQuery.isError
                ? unavailable
                : { value: undefined };

        const statuses = list.flatMap(
            ({ deployment }) => deployment?.status ?? [],
        );

        const failed = statuses.filter(
            (status) => status === "failed",
        ).length;

        if (!list.length)
            return { value: "None", variant: "secondary" };

        if (failed)
            return { value: `${failed} failed`, variant: "error" };

        if (statuses.some(isActiveDeploymentStatus))
            return { value: "Starting", variant: "info" };

        const ready = statuses.filter(
            (status) => status === "ready",
        ).length;

        return ready === list.length
            ? { value: `${ready} ready`, variant: "success" }
            : {
                  value: `${ready} of ${list.length} ready`,
                  variant: "warning",
              };
    });

    const backups = $derived.by((): State => {
        const volumes = backupsQuery.data?.volumes;

        if (!volumes)
            return backupsQuery.isError
                ? unavailable
                : { value: undefined };

        const saved = volumes.flatMap(({ backup }) => backup ?? []);

        const failing = saved.filter(({ problem }) => problem).length;

        if (failing)
            return { value: `${failing} failing`, variant: "error" };

        return saved.length
            ? {
                  value: `${saved.length} of ${volumes.length} volumes`,
                  variant: "success",
              }
            : { value: "Not set up", variant: "secondary" };
    });

    const status = $derived(monitoringStatus(monitoring));

    const settings = { href: "?tab=settings" };

    const summary = $derived<SummaryRow[]>([
        {
            label: "Domain",
            value: domainQuery.isError
                ? "Unavailable"
                : domainQuery.data &&
                  (domainQuery.data.domain ?? "Not set"),
            mono: !!domainQuery.data?.domain,
            ...settings,
        },
        { label: "Ingress", ...ingress, ...settings },
        {
            label: "Monitoring",
            value: status.label,
            variant: status.variant,
            ...settings,
        },
        { label: "Builders", ...builders, ...settings },
        { label: "Backups", ...backups, href: "?tab=backups" },
        ...(cluster.sidecarUrl
            ? [
                  {
                      label: "Sidecar",
                      value: new URL(cluster.sidecarUrl).host,
                      mono: true,
                      ...settings,
                  },
              ]
            : []),
    ]);

    const opened = $derived(
        view.dialog.current === "machine" ||
            view.dialog.current === "machine-disk"
            ? machines.find(({ id }) => id === view.machine.current)
            : undefined,
    );
</script>

<div class="@container">
    <div
        class="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_19rem]"
    >
        <!-- Beside the rail on a small laptop the tables have little room, so their cells are tighter. -->
        <div class="min-w-0 space-y-4 @max-5xl:[&_:is(td,th)]:px-3">
            <AttentionList items={problems} />
            <ClusterMachinesTable
                clusterId={cluster.id}
                {machines}
                {info}
                usage={monitored ? usage.machines : null}
                pending={usage.pending}
                ondetails={({ id }) =>
                    void view.set({ dialog: "machine", machine: id })}
                ondisk={({ id }) =>
                    void view.set({
                        dialog: "machine-disk",
                        machine: id,
                    })}
                onadd={cluster.canInitialize
                    ? () => void view.set({ dialog: "add-machine" })
                    : undefined}
                onremove={cluster.canInitialize
                    ? ({ id }) =>
                          void view.set({
                              dialog: "remove-machine",
                              machine: id,
                          })
                    : undefined}
            />
            <ClusterProjectsTable
                clusterId={cluster.id}
                services={monitored ? usage.services : null}
                pending={usage.pending || usage.servicesPending}
            />
        </div>
        <div class="min-w-0 space-y-4">
            <SummaryCard title="Cluster" rows={summary} />
            <!-- Links are paths between machines, so a single machine has none to show. -->
            {#if machines.length > 1}
                <ClusterLatency
                    {machines}
                    links={diagnostics.links}
                />
            {/if}
        </div>
    </div>
</div>

{#if opened && view.dialog.current === "machine-disk"}
    <MachineDiskDialog
        clusterId={cluster.id}
        machine={opened}
        canManage={cluster.canInitialize}
        onclose={() => void view.set({ dialog: null, machine: null })}
    />
{:else if opened}
    <MachineDetailsDialog
        machine={opened}
        info={info?.get(opened.id)}
        onclose={() => void view.set({ dialog: null, machine: null })}
    />
{/if}
