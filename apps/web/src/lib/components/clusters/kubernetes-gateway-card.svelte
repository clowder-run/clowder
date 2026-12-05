<!-- The Gateway new HTTPRoutes attach to unless someone picks another, among the cluster's Gateways. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import CircleAlert from "phosphor-svelte/lib/WarningCircleIcon";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";

    let { clusterId }: { clusterId: string } = $props();

    const query = createQuery(() =>
        orpc.cluster.listGateways.queryOptions({
            input: { clusterId },
        }),
    );

    const update = createMutation(() =>
        orpc.cluster.setDefaultGateway.mutationOptions({
            onSuccess: () =>
                queryClient.invalidateQueries({
                    queryKey: orpc.cluster.listGateways.key(),
                }),
        }),
    );

    const NONE = "none";

    const items = $derived([
        { label: "None", value: NONE },
        ...(query.data?.gateways ?? []).map((gateway) => ({
            label: gateway.id,
            value: gateway.id,
        })),
        // A default whose Gateway was deleted stays picked until someone changes it.
        ...(query.data?.defaultGateway &&
        !query.data.gateways.some(
            (gateway) => gateway.id === query.data.defaultGateway,
        )
            ? [
                  {
                      label: `${query.data.defaultGateway} (not found)`,
                      value: query.data.defaultGateway,
                  },
              ]
            : []),
    ]);
</script>

<!-- Stock k3s installs the Gateway API CRDs without a Gateway: nothing to pick, so no card. -->
{#if !query.isSuccess || query.data.gateways.length || query.data.defaultGateway}
    <div class="grid gap-6 lg:grid-cols-3">
        <Frame class="min-w-0">
            <FrameHeader class="px-2.5 py-3">
                <FrameTitle>Default Gateway</FrameTitle>
            </FrameHeader>
            <FramePanel class="space-y-3 p-4">
                {#if query.isPending}
                    <Skeleton loading label="Loading Gateways">
                        <p class="h-8 text-sm">
                            gateway-system/public
                        </p>
                    </Skeleton>
                {:else if query.isError}
                    <Alert variant="error">
                        <CircleAlert aria-hidden="true" />
                        <AlertDescription>
                            Unable to list the Gateways: {query.error
                                .message}
                        </AlertDescription>
                    </Alert>
                {:else}
                    <Select
                        value={query.data.defaultGateway ?? NONE}
                        {items}
                        disabled={update.isPending}
                        onValueChange={(next) =>
                            update.mutate({
                                clusterId,
                                gateway: next === NONE ? null : next,
                            })}
                    >
                        <SelectTrigger
                            class="max-w-80"
                            aria-label="Default Gateway"
                        >
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {#each items as item (item.value)}
                                <SelectItem
                                    value={item.value}
                                    label={item.label}
                                />
                            {/each}
                        </SelectContent>
                    </Select>
                    <p class="text-xs text-muted-foreground">
                        New domains route through it unless you pick
                        another. Projects only see Gateways that take
                        routes from their namespace.
                    </p>
                    {#if update.isError}
                        <p
                            class="text-xs text-destructive-foreground"
                            role="alert"
                        >
                            {update.error.message}
                        </p>
                    {/if}
                {/if}
            </FramePanel>
        </Frame>
    </div>
{/if}
