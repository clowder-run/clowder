<!-- A Kubernetes cluster's nodes, Clowder's namespaces and the pods that aren't running. -->
<script lang="ts">
    import { projectHref } from "$lib/api/hrefs";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
    } from "$lib/components/ui/empty";
    import {
        Frame,
        FrameHeader,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import {
        Meter,
        MeterIndicator,
        MeterTrack,
    } from "$lib/components/ui/meter";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import { ago } from "$lib/format";
    import { bytes, usedOfTotal } from "$lib/observability";
    import clusterReads from "@clowder/kubernetes/cluster-reads.yaml?raw";
    import serviceAccount from "@clowder/kubernetes/service-account.yaml?raw";
    import type { AppRouterClient } from "@clowder/api/routers/index";
    import ConnectionField from "./connection-field.svelte";
    import CopyServiceAccountButton from "./copy-service-account-button.svelte";
    import OsLogo from "./os-logo.svelte";
    import { machineSystem } from "./os";

    type Inventory = Awaited<
        ReturnType<
            AppRouterClient["cluster"]["getKubernetesInventory"]
        >
    >;

    let {
        inventory,
        namespaces,
    }: {
        inventory: Inventory;
        /** The only namespaces the token reaches, or null. */
        namespaces: string[] | null;
    } = $props();

    const now = Date.now();

    const cores = (value: number) =>
        value.toLocaleString(undefined, { maximumFractionDigits: 1 });
</script>

{#snippet usage(
    requested: number | null,
    allocatable: number,
    text: string,
)}
    <div class="min-w-20 space-y-1.5">
        <span class="block tabular-nums">{text}</span>
        {#if requested !== null && allocatable > 0}
            <Meter
                value={Math.min(100, (requested / allocatable) * 100)}
                aria-label="Requested"
            >
                <MeterTrack class="h-1.5 rounded-full">
                    <MeterIndicator class="rounded-full" />
                </MeterTrack>
            </Meter>
        {/if}
    </div>
{/snippet}

<Frame class="min-w-0">
    <FrameHeader class="px-2.5 py-3">
        <FrameTitle class="flex items-center gap-2">
            Nodes
            {#if inventory.nodes}
                <Badge variant="secondary">
                    {inventory.nodes.length}
                </Badge>
            {/if}
        </FrameTitle>
    </FrameHeader>
    {#if inventory.nodes === null}
        <div class="space-y-3 p-4 text-sm text-muted-foreground">
            {#if namespaces}
                <p>
                    The token can't list nodes. This lets it list them
                    and read what volumes and domains need:
                    StorageClasses, IngressClasses, and Gateways in
                    every namespace. Reload this page after running
                    it.
                </p>
                <ConnectionField
                    label="Allow reading them"
                    value={`kubectl apply -f - <<'CLOWDER_YAML'\n${clusterReads}CLOWDER_YAML`}
                />
            {:else if !inventory.shippedAccount}
                <p>
                    The token can't list nodes. Allow its account to
                    list nodes in a ClusterRole, then reload this
                    page.
                </p>
            {:else}
                <p>
                    The token can't list nodes. Re-apply clowder.yaml
                    to allow it, then reload this page.
                </p>
                <CopyServiceAccountButton yaml={serviceAccount} />
                <ConnectionField
                    label="Apply it"
                    value="kubectl apply -f clowder.yaml"
                />
            {/if}
        </div>
    {:else}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <TableHead>Node</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>CPU</TableHead>
                    <TableHead>Memory</TableHead>
                    <TableHead class="text-right">Pods</TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each inventory.nodes as node (node.name)}
                    <TableRow>
                        <TableCell
                            class="min-w-52 whitespace-normal wrap-anywhere"
                        >
                            <span class="flex items-center gap-2.5">
                                <OsLogo os={node.os} />
                                <span class="min-w-0">
                                    <span
                                        class="flex flex-wrap items-center gap-x-2 leading-5 font-medium"
                                    >
                                        {node.name}
                                        {#each node.roles as role (role)}
                                            <Badge
                                                variant="secondary"
                                            >
                                                {role}
                                            </Badge>
                                        {/each}
                                    </span>
                                    <span
                                        class="block text-xs leading-4 text-muted-foreground"
                                        title={node.os}
                                    >
                                        {[
                                            node.os &&
                                                machineSystem(
                                                    node.os,
                                                    node.arch,
                                                ),
                                            node.kubeletVersion,
                                        ]
                                            .filter(Boolean)
                                            .join(", ")}
                                    </span>
                                </span>
                            </span>
                        </TableCell>
                        <TableCell>
                            <span class="flex flex-wrap gap-1">
                                <Badge
                                    variant={node.ready
                                        ? "success"
                                        : "error"}
                                >
                                    {node.ready
                                        ? "Ready"
                                        : "Not ready"}
                                </Badge>
                                {#if !node.schedulable}
                                    <Badge variant="warning">
                                        Cordoned
                                    </Badge>
                                {/if}
                            </span>
                        </TableCell>
                        <TableCell>
                            {@render usage(
                                node.cpu.requested,
                                node.cpu.allocatable,
                                node.cpu.requested === null
                                    ? `${cores(node.cpu.allocatable)} cores`
                                    : `${cores(node.cpu.requested)} / ${cores(node.cpu.allocatable)}`,
                            )}
                        </TableCell>
                        <TableCell>
                            {@render usage(
                                node.memory.requested,
                                node.memory.allocatable,
                                node.memory.requested === null
                                    ? bytes(node.memory.allocatable)
                                    : usedOfTotal(
                                          node.memory.requested,
                                          node.memory.allocatable,
                                          bytes,
                                      ),
                            )}
                        </TableCell>
                        <TableCell class="text-right tabular-nums">
                            {node.pods ?? "—"}
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {/if}
</Frame>

<Frame class="min-w-0">
    <FrameHeader class="px-2.5 py-3">
        <FrameTitle>Namespaces</FrameTitle>
    </FrameHeader>
    {#if inventory.namespaces.length === 0}
        <Empty class="p-8 md:py-8">
            <EmptyHeader>
                <EmptyDescription>
                    Nothing is deployed to this cluster yet.
                </EmptyDescription>
            </EmptyHeader>
        </Empty>
    {:else}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <TableHead>Namespace</TableHead>
                    <TableHead>Project</TableHead>
                    <TableHead>Environment</TableHead>
                    <TableHead>Pods</TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each inventory.namespaces as namespace (namespace.name)}
                    <TableRow>
                        <TableCell
                            class="min-w-44 font-mono text-xs leading-4 whitespace-normal wrap-anywhere"
                        >
                            {namespace.name}
                        </TableCell>
                        <TableCell>
                            <a
                                class="hover:underline"
                                href={projectHref(
                                    namespace.projectId,
                                    namespace.environmentId,
                                )}
                            >
                                {namespace.project}
                            </a>
                        </TableCell>
                        <TableCell class="text-muted-foreground">
                            {namespace.environment}
                        </TableCell>
                        <TableCell class="tabular-nums">
                            {#if namespace.pods}
                                {namespace.pods.running} running
                                {#if namespace.pods.pending > 0}
                                    <span
                                        class="text-warning-foreground"
                                    >
                                        · {namespace.pods.pending} pending
                                    </span>
                                {/if}
                                {#if namespace.pods.failing > 0}
                                    <span
                                        class="text-destructive-foreground"
                                    >
                                        · {namespace.pods.failing} failing
                                    </span>
                                {/if}
                            {:else}
                                <span class="text-warning-foreground">
                                    The token can't list them
                                </span>
                            {/if}
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {/if}
</Frame>

{#if inventory.problems.length > 0}
    <Frame class="min-w-0">
        <FrameHeader class="px-2.5 py-3">
            <FrameTitle>Pods not running</FrameTitle>
        </FrameHeader>
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <TableHead>Pod</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead class="text-right">Restarts</TableHead>
                    <TableHead>Started</TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each inventory.problems as pod (`${pod.namespace}/${pod.name}`)}
                    <TableRow>
                        <TableCell
                            class="min-w-44 font-mono text-xs leading-4 whitespace-normal wrap-anywhere"
                        >
                            {pod.name}
                            <span class="block text-muted-foreground">
                                {pod.namespace}
                            </span>
                        </TableCell>
                        <TableCell class="min-w-44 whitespace-normal">
                            <span
                                class="line-clamp-2 leading-5 wrap-anywhere"
                                title={pod.reason}
                            >
                                {pod.reason}
                            </span>
                        </TableCell>
                        <TableCell class="text-right tabular-nums">
                            {pod.restarts}
                        </TableCell>
                        <TableCell class="text-muted-foreground">
                            {pod.startedAt
                                ? ago(pod.startedAt, now)
                                : "—"}
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    </Frame>
{/if}
