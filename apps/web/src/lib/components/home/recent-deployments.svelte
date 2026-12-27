<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import DeploymentRow from "$lib/components/deployments/deployment-row.svelte";
    import { Button } from "$lib/components/ui/button";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { placeholderDeployment } from "$lib/deployments/list";
    import { useLiveDeployments } from "$lib/deployments/live-list.svelte";
    import { isActiveDeploymentStatus } from "$lib/deployments/status";
    import { createQuery } from "@tanstack/svelte-query";
    import ArrowRight from "$lib/lunicons/ArrowRightIcon.svelte";

    let { onchange }: { onchange: () => void } = $props();

    const limit = 5;

    const deploymentsQuery = createQuery(() =>
        orpc.cluster.listAllDeployments.queryOptions({
            input: { limit },
        }),
    );

    const live = useLiveDeployments(
        () => onchange(),
        () =>
            (deploymentsQuery.data?.items ?? []).some((item) =>
                isActiveDeploymentStatus(item.status),
            ),
    );
</script>

<Frame class="min-w-0">
    <FrameHeader
        class="flex-row flex-wrap items-center justify-between gap-2 py-3"
    >
        <FrameTitle class="text-base">
            <h2>Recent deployments</h2>
        </FrameTitle>
        <Button size="sm" variant="ghost" href="/deployments">
            View all
            <ArrowRight class="size-4" aria-hidden="true" />
        </Button>
    </FrameHeader>
    <FramePanel class="overflow-hidden p-0">
        {#if deploymentsQuery.isPending}
            <Skeleton loading label="Loading deployments">
                <ul class="divide-y">
                    {#each { length: limit }, index (index)}
                        <DeploymentRow
                            deployment={placeholderDeployment}
                            now={live.now}
                        />
                    {/each}
                </ul>
            </Skeleton>
        {:else if deploymentsQuery.isError}
            <p class="px-5 py-4 text-sm text-muted-foreground">
                Unable to load deployments: {deploymentsQuery.error
                    .message}
            </p>
        {:else}
            <ul class="divide-y">
                {#each deploymentsQuery.data.items as deployment (deployment.id)}
                    <DeploymentRow {deployment} now={live.now} />
                {:else}
                    <li
                        class="px-5 py-4 text-sm text-muted-foreground"
                    >
                        No deployments yet.
                    </li>
                {/each}
            </ul>
        {/if}
    </FramePanel>
</Frame>
