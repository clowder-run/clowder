<!-- Where a new domain's route goes: a Gateway when one takes the project's routes, else an IngressClass. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import { Field } from "$lib/components/ui/field";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { createQuery } from "@tanstack/svelte-query";
    import { getCanvasCluster } from "./context";
    import GatewaySelect from "./gateway-select.svelte";
    import {
        newRouteKind,
        type RouteKind,
    } from "./panel/manifest-edits";

    let {
        id,
        projectId,
        hostname,
        kind = $bindable(null),
        value = $bindable(""),
    }: {
        id: string;
        projectId: string;
        /** The domain being routed. */
        hostname: string;
        /** Null while loading, or when the cluster can route domains neither way. */
        kind?: RouteKind | null;
        /** The Gateway as `namespace/name`, or the IngressClass; empty until one is picked. */
        value?: string;
    } = $props();

    const cluster = getCanvasCluster();

    const gatewaysOn = $derived(
        cluster.capabilities?.gateways === true,
    );

    const ingressOn = $derived(
        cluster.capabilities?.ingress === true,
    );

    const gateways = createQuery(() =>
        orpc.cluster.listGateways.queryOptions({
            input: { clusterId: cluster.id, projectId },
            enabled: gatewaysOn,
        }),
    );

    const ingressClasses = createQuery(() =>
        orpc.cluster.listIngressClasses.queryOptions({
            input: { clusterId: cluster.id },
            enabled: ingressOn,
        }),
    );

    // Both answers are needed first, so the form doesn't switch kinds once the Gateways load.
    const loading = $derived(
        (gatewaysOn && gateways.isPending) ||
            (ingressOn && ingressClasses.isPending),
    );

    $effect(() => {
        const next = loading
            ? null
            : newRouteKind(
                  gateways.data?.gateways.length ?? 0,
                  ingressClasses.data?.length ?? 0,
              );

        if (next !== kind) {
            kind = next;
            value = "";
        }
    });

    // The cluster's default class, or the only one there is.
    $effect(() => {
        const classes = ingressClasses.data ?? [];

        if (
            kind !== "Ingress" ||
            classes.some((entry) => entry.name === value)
        )
            return;

        value =
            (
                classes.find((entry) => entry.isDefault) ??
                (classes.length === 1 ? classes[0] : undefined)
            )?.name ?? "";
    });
</script>

<Field>
    <Label for={id} required>
        {kind === "Ingress" ? "Ingress class" : "Gateway"}
    </Label>
    {#if loading}
        <Skeleton loading label="Loading Gateways">
            <p class="h-8 rounded-lg border">public</p>
        </Skeleton>
    {:else if kind === "Ingress"}
        <Select
            bind:value
            items={(ingressClasses.data ?? []).map((entry) => ({
                label: entry.name,
                value: entry.name,
            }))}
            required
        >
            <SelectTrigger {id} aria-label="Ingress class">
                <SelectValue placeholder="Select an Ingress class" />
            </SelectTrigger>
            <SelectContent>
                {#each ingressClasses.data ?? [] as entry (entry.name)}
                    <SelectItem value={entry.name} label={entry.name}>
                        <span class="flex min-w-0 items-center gap-2">
                            <span class="truncate">{entry.name}</span>
                            <span
                                class="text-xs text-muted-foreground"
                            >
                                {entry.controller}
                            </span>
                        </span>
                    </SelectItem>
                {/each}
            </SelectContent>
        </Select>
        <p class="text-xs text-muted-foreground">
            Networking shows the DNS record once the Ingress is
            deployed. HTTPS uses the controller's default certificate
            until TLS is set up on the cluster.
        </p>
    {:else if kind === "HTTPRoute" || gatewaysOn}
        <!-- Also says why no Gateway is offered. -->
        <GatewaySelect
            {id}
            clusterId={cluster.id}
            {projectId}
            {hostname}
            bind:value
        />
    {:else if ingressClasses.isError}
        <p class="text-xs text-destructive-foreground" role="alert">
            {ingressClasses.error.message}
        </p>
    {:else}
        <p class="text-xs text-muted-foreground">
            Domains need a Gateway API controller or an Ingress
            controller on the cluster. The cluster's page says what's
            missing.
        </p>
    {/if}
</Field>
