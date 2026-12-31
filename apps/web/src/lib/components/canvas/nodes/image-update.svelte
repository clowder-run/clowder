<!--
    On a card whose image has a newer release: another tag, or a newer image under the same one. A click
    stages it, to deploy like any change.
-->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import { Spinner } from "$lib/components/ui/spinner";
    import { toastManager } from "$lib/components/ui/toast";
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
            deploymentStatus: string | null;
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

    const deploying = $derived(
        resource.deploymentStatus === "queued" ||
            resource.deploymentStatus === "running",
    );

    const offers = $derived(
        query.data?.filter(
            (item) =>
                item.resourceId === resource.id &&
                item.service === service &&
                item.from === image,
        ),
    );

    // A newer release says more than a newer build of this one.
    const update = $derived(
        offers?.find(({ kind }) => kind === "tag") ??
            (!deploying ? offers?.[0] : undefined),
    );

    // Edited somewhere else, like in the Compose tab, or deployed.
    watch(
        [() => image, () => deploying],
        () => {
            void queryClient.invalidateQueries({
                queryKey: orpc.resources.listImageUpdates.key(),
            });
        },
        { lazy: true },
    );

    // Also when it's refused: then this card shows something outdated. The spinner goes on until the
    // card has the new state, not for the queries that read the cluster.
    const onSettled = () => {
        void queryClient.invalidateQueries({
            queryKey: orpc.resources.key(),
        });

        return queryClient.refetchQueries({
            queryKey: orpc.resources.getProjectGraph.key(),
            type: "active",
        });
    };

    const mutation = createMutation(() =>
        orpc.resources.updateImage.mutationOptions({
            onError: (error) => {
                void toastManager.add({
                    title: `Couldn't update ${service}`,
                    description: error.message,
                    type: "error",
                });
            },
            onSettled,
        }),
    );
</script>

{#if update}
    <Tooltip>
        <TooltipTrigger
            class="nodrag nopan ml-auto flex size-6 shrink-0 items-center justify-center rounded-md text-info-foreground transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={update.kind === "tag"
                ? `Update ${service} to ${update.to}`
                : `Pull the newest ${update.from} for ${service}`}
            disabled={mutation.isPending}
            onclick={(event) => {
                // Not the card, which would open its panel.
                event.stopPropagation();

                mutation.mutate({
                    projectId: resource.projectId,
                    resourceId: resource.id,
                    service,
                    from: update.from,
                    to: update.kind === "tag" ? update.to : undefined,
                });
            }}
        >
            {#if mutation.isPending}
                <Spinner class="size-5" aria-hidden="true" />
            {:else}
                <ArrowUpCircle class="size-5" aria-hidden="true" />
            {/if}
        </TooltipTrigger>
        <TooltipPopup>Update available</TooltipPopup>
    </Tooltip>
{/if}
