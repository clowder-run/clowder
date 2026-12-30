<!--
    On a card whose image has a newer release. For another tag, a click puts it in the Compose file, to
    deploy like any change. For a newer image under the same tag, it asks to deploy that right away.
-->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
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
        canPull,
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
        /** Not with staged changes, which would ship along. */
        canPull: boolean;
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
            (canPull && !deploying ? offers?.[0] : undefined),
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
        orpc.resources.updateImage.mutationOptions({ onSettled }),
    );

    let pullOpen = $state(false);

    const pullState = createMutation(() =>
        orpc.resources.deploy.mutationOptions({
            onSuccess: () => {
                pullOpen = false;
            },
            onSettled,
        }),
    );
</script>

{#if update}
    <Tooltip>
        <TooltipTrigger
            class="nodrag nopan absolute top-2 right-2 flex size-7 items-center justify-center rounded-md text-info-foreground transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={update.kind === "tag"
                ? `Update ${service} to ${update.to}`
                : `Pull the newest ${update.from} for ${service}`}
            disabled={mutation.isPending}
            onclick={(event) => {
                // Not the card, which would open its panel.
                event.stopPropagation();

                if (update.kind === "pull") {
                    pullState.reset();
                    pullOpen = true;

                    return;
                }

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

<ConfirmDialog
    bind:open={pullOpen}
    title={`Pull the newest ${image}?`}
    description={`${service} restarts on it. Rolling back can't bring the image it runs now back.`}
    confirmLabel="Pull and deploy"
    pending={pullState.isPending}
    error={pullState.error?.message ?? ""}
    onconfirm={() =>
        pullState.mutate({
            projectId: resource.projectId,
            resourceId: resource.id,
            pull: [service],
        })}
/>
