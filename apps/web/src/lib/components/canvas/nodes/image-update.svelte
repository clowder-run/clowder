<!-- On a card whose image has a newer release: a click puts it in the Compose file, to deploy like any change. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import { Spinner } from "$lib/components/ui/spinner";
    import {
        Tooltip,
        TooltipPopup,
        TooltipTrigger,
    } from "$lib/components/ui/tooltip";
    import ArrowUpCircle from "$lib/lunicons/ArrowUpCircleIcon.svelte";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";

    import { watch } from "runed";

    let {
        resource,
        service,
        image,
    }: {
        resource: {
            id: string;
            projectId: string;
            environmentId: string;
        };
        service: string;
        /** What the card runs, as drawn now: an update for another image is outdated. */
        image: string | undefined;
    } = $props();

    // Every card of the canvas asks the same, so it's fetched once.
    const query = createQuery(() =>
        orpc.resources.listImageUpdates.queryOptions({
            input: {
                projectId: resource.projectId,
                environmentId: resource.environmentId,
            },
            staleTime: 10 * 60_000,
            retry: false,
        }),
    );

    const update = $derived(
        query.data?.find(
            (item) =>
                item.resourceId === resource.id &&
                item.service === service &&
                item.from === image,
        ),
    );

    // Edited somewhere else, like in the Compose tab.
    watch(
        () => image,
        () => {
            void queryClient.invalidateQueries({
                queryKey: orpc.resources.listImageUpdates.key(),
            });
        },
        { lazy: true },
    );

    const mutation = createMutation(() =>
        orpc.resources.updateImage.mutationOptions({
            // Also when it's refused: then the image isn't what this card shows. The spinner goes on
            // until the card has the new one, not for the queries that read the cluster.
            onSettled: () => {
                void queryClient.invalidateQueries({
                    queryKey: orpc.resources.key(),
                });

                return queryClient.refetchQueries({
                    queryKey: orpc.resources.getProjectGraph.key(),
                    type: "active",
                });
            },
        }),
    );
</script>

{#if update}
    <Tooltip>
        <TooltipTrigger
            class="nodrag nopan absolute top-2 right-2 flex size-7 items-center justify-center rounded-md text-info-foreground transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Update {service} to {update.to}"
            disabled={mutation.isPending}
            onclick={(event) => {
                // Not the card, which would open its panel.
                event.stopPropagation();
                mutation.mutate({
                    projectId: resource.projectId,
                    resourceId: resource.id,
                    service,
                    from: update.from,
                    to: update.to,
                });
            }}
        >
            {#if mutation.isPending}
                <Spinner class="size-4" aria-hidden="true" />
            {:else}
                <ArrowUpCircle class="size-4" aria-hidden="true" />
            {/if}
        </TooltipTrigger>
        <TooltipPopup>Update available</TooltipPopup>
    </Tooltip>
{/if}
