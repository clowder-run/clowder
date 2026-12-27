<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import { FramePanel } from "$lib/components/ui/frame";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        allExited,
        containerInfo,
    } from "$lib/resources/container-info";
    import CircleCheck from "$lib/lunicons/CheckCircleIcon.svelte";
    import CircleX from "$lib/lunicons/XCircleIcon.svelte";
    import EyeOff from "$lib/lunicons/EyeOffIcon.svelte";
    import Globe from "$lib/lunicons/GlobeIcon.svelte";
    import Layers from "$lib/lunicons/LayersIcon.svelte";
    import { createQuery } from "@tanstack/svelte-query";
    import * as v from "valibot";
    import type {
        CanvasGraph,
        CanvasResource,
        CanvasService,
    } from "../graph";

    let {
        clusterId,
        resource,
        services,
        workload,
    }: {
        clusterId: string;
        resource: CanvasResource;
        services: CanvasService[];
        /** Who the workload is, from its snapshot; null when the snapshot no longer parses. */
        workload: CanvasGraph[number]["importedWorkload"];
    } = $props();

    // Read live: the snapshot only says which workload this is.
    const containersQuery = createQuery(() =>
        orpc.resources.getContainers.queryOptions({
            input: {
                clusterId,
                projectId: resource.projectId,
                resourceId: resource.id,
            },
            enabled: clusterId.length > 0,
            refetchInterval: 30_000,
        }),
    );

    const containers = $derived(containersQuery.data ?? []);

    const stopped = $derived(allExited(containers));

    const domains = $derived(
        services.flatMap((service) => service.domains),
    );

    const imageSchema = v.object({
        Config: v.object({
            Image: v.pipe(v.string(), v.minLength(1)),
        }),
    });

    // Each container's image, in order. A placeholder, for a CronJob between runs or a workload
    // that's gone, runs none.
    const images = $derived(
        containers.map(({ container }) => {
            const parsed = v.safeParse(imageSchema, container);

            return parsed.success ? parsed.output.Config.Image : null;
        }),
    );
</script>

<!-- Deployments' layout, without deployments: Clowder never deploys or changes this workload. -->
<div class="flex h-full min-h-0 flex-col gap-1">
    <FramePanel class="min-h-0 divide-y overflow-y-auto bg-card p-0">
        <div class="flex items-center gap-4 px-4 py-3 text-sm">
            {#if domains.length}
                <a
                    href="https://{domains[0]}"
                    target="_blank"
                    rel="noreferrer"
                    class="flex min-w-0 items-center gap-2 hover:underline"
                >
                    <Globe
                        class="size-4 shrink-0 text-success-foreground"
                        aria-hidden="true"
                    />
                    <span class="truncate">{domains[0]}</span>
                    {#if domains.length > 1}
                        <span class="text-muted-foreground">
                            + {domains.length - 1} more
                        </span>
                    {/if}
                </a>
            {:else}
                <span
                    class="flex items-center gap-2 text-muted-foreground"
                >
                    <EyeOff class="size-4" aria-hidden="true" />
                    Unexposed service
                </span>
            {/if}
            {#if containersQuery.data}
                <span
                    class="ml-auto flex shrink-0 items-center gap-2 text-muted-foreground"
                >
                    <Layers class="size-4" aria-hidden="true" />
                    {containers.length}
                    {containers.length === 1
                        ? "Container"
                        : "Containers"}
                </span>
            {/if}
        </div>

        {#if workload}
            <dl class="divide-y text-sm">
                <div
                    class="flex h-11 items-center justify-between gap-4 px-4"
                >
                    <dt class="shrink-0 text-muted-foreground">
                        Namespace
                    </dt>
                    <dd
                        class="min-w-0 truncate font-mono text-[13px]"
                    >
                        {workload.namespace}
                    </dd>
                </div>
                <div
                    class="flex h-11 items-center justify-between gap-4 px-4"
                >
                    <dt class="shrink-0 text-muted-foreground">
                        Kind
                    </dt>
                    <dd>{workload.kind}</dd>
                </div>
                {#if workload.schedule}
                    <div
                        class="flex h-11 items-center justify-between gap-4 px-4"
                    >
                        <dt class="shrink-0 text-muted-foreground">
                            Schedule
                        </dt>
                        <dd
                            class="min-w-0 truncate font-mono text-[13px]"
                        >
                            {workload.schedule}
                        </dd>
                    </div>
                {/if}
            </dl>
        {/if}

        <!-- The resource Containers list recipe: name, then the image it runs. -->
        <ul class="py-1.5">
            {#if containersQuery.isPending}
                <li>
                    <Skeleton
                        loading
                        count={2}
                        label="Loading containers"
                    >
                        <div
                            class="grid grid-cols-[16px_1fr_auto] gap-3 px-4 py-2 text-sm"
                        >
                            <span>.</span>
                            <span>container-name</span>
                            <span>running</span>
                        </div>
                    </Skeleton>
                </li>
            {:else if containersQuery.isError}
                <li
                    class="px-4 py-2 text-sm text-destructive-foreground"
                >
                    Unable to load containers: {containersQuery.error
                        .message}
                </li>
            {:else}
                {#each containers as item, index (`${item.machineId}-${item.container.Id ?? index}`)}
                    {@const info = containerInfo(item.container)}
                    {@const image = images[index]}
                    <li
                        class="grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 text-sm"
                    >
                        {#if info.health === "unhealthy" || info.status === "exited"}
                            <CircleX
                                class={[
                                    "size-4",
                                    stopped
                                        ? "text-muted-foreground"
                                        : "text-destructive-foreground",
                                ]}
                                aria-hidden="true"
                            />
                        {:else}
                            <CircleCheck
                                class="size-4 text-success-foreground"
                                aria-hidden="true"
                            />
                        {/if}
                        <span class="min-w-0 truncate">
                            {info.name}
                            <!-- A pending pod has no node yet. -->
                            {#if item.machineName || item.machineId}
                                <span class="text-muted-foreground">
                                    · {item.machineName ||
                                        item.machineId}
                                </span>
                            {/if}
                        </span>
                        <span
                            class="text-muted-foreground capitalize"
                        >
                            {info.health === "Unknown"
                                ? info.status
                                : info.health}
                        </span>
                        {#if image}
                            <span
                                class="col-start-2 col-end-4 truncate font-mono text-xs text-muted-foreground"
                                title={image}
                            >
                                {image}
                            </span>
                        {/if}
                        <!-- Also when stopped: it says why, such as the workload being deleted. -->
                        {#if info.error}
                            <span
                                class="col-start-2 col-end-4 text-xs break-words text-destructive-foreground"
                            >
                                {info.error}
                            </span>
                        {/if}
                    </li>
                {:else}
                    <li
                        class="px-4 py-2 text-sm text-muted-foreground"
                    >
                        No containers are running.
                    </li>
                {/each}
            {/if}
        </ul>
    </FramePanel>
</div>
