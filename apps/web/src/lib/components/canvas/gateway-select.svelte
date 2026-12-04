<!-- Picks a Gateway that takes the project's HTTPRoutes, preselecting the cluster's default. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import DnsRecord from "$lib/components/shared/dns-record.svelte";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { dnsRecord } from "$lib/dns";
    import { createQuery } from "@tanstack/svelte-query";

    let {
        id,
        clusterId,
        projectId,
        hostname,
        value = $bindable(""),
    }: {
        id: string;
        clusterId: string;
        projectId: string;
        /** The domain being routed, for the DNS record to point at the Gateway. */
        hostname: string;
        /** `namespace/name`; empty until one is picked. */
        value?: string;
    } = $props();

    const query = createQuery(() =>
        orpc.cluster.listGateways.queryOptions({
            input: { clusterId, projectId },
        }),
    );

    const gateways = $derived(query.data?.gateways ?? []);

    // The default, or the only Gateway there is.
    $effect(() => {
        if (value || !query.data) return;

        const preferred =
            gateways.find(
                (gateway) => gateway.id === query.data.defaultGateway,
            ) ?? (gateways.length === 1 ? gateways[0] : undefined);

        if (preferred) value = preferred.id;
    });

    const address = $derived(
        gateways.find((gateway) => gateway.id === value)
            ?.addresses[0],
    );
</script>

{#if query.isPending}
    <Skeleton loading label="Loading Gateways">
        <p class="h-8 rounded-lg border">public</p>
    </Skeleton>
{:else if query.isError}
    <p class="text-xs text-destructive-foreground" role="alert">
        {query.error.message}
    </p>
{:else if gateways.length === 0}
    <p class="text-xs text-muted-foreground">
        No Gateway on this cluster takes HTTPRoutes from this
        project's namespace.
    </p>
{:else}
    <Select
        bind:value
        items={gateways.map((gateway) => ({
            label: gateway.id,
            value: gateway.id,
        }))}
        required
    >
        <SelectTrigger {id} aria-label="Gateway">
            <SelectValue placeholder="Select a Gateway" />
        </SelectTrigger>
        <SelectContent>
            {#each gateways as gateway (gateway.id)}
                <SelectItem value={gateway.id} label={gateway.id}>
                    <span class="flex min-w-0 items-center gap-2">
                        <span class="truncate">{gateway.id}</span>
                        <span class="text-xs text-muted-foreground">
                            {gateway.listeners
                                .map(
                                    (listener) =>
                                        `${listener.protocol} :${listener.port}`,
                                )
                                .join(", ")}
                        </span>
                    </span>
                </SelectItem>
            {/each}
        </SelectContent>
    </Select>
    {#if address && hostname}
        <DnsRecord
            record={dnsRecord(hostname, address.value)}
            title="Point the domain at the Gateway with this record. TLS comes from the Gateway's listeners."
        />
    {:else if value && !address}
        <p class="text-xs text-muted-foreground">
            The Gateway has no address yet. Point the domain at its
            load balancer once it has one.
        </p>
    {/if}
{/if}
