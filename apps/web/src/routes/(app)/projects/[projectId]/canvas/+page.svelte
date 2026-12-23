<script lang="ts">
    import { page } from "$app/state";
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import ProjectCanvas from "$lib/components/canvas/project-canvas.svelte";
    import { useEnvironment } from "$lib/components/canvas/environment.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        streamErrorToast,
        subscribeToStream,
    } from "$lib/deployments/stream";
    import { createQuery } from "@tanstack/svelte-query";
    import { onMount } from "svelte";

    const projectId = $derived(page.params.projectId ?? "");

    const environment = useEnvironment();

    const environmentId = $derived(environment.current ?? undefined);

    const projectQuery = createQuery(() =>
        orpc.projects.getProject.queryOptions({
            input: { projectId },
            enabled: projectId.length > 0,
        }),
    );

    const resourcesQuery = createQuery(() =>
        orpc.resources.listResources.queryOptions({
            input: { projectId, environmentId },
            enabled: projectId.length > 0,
            // Poll while a bucket or sandbox job runs, so one that is removed leaves the canvas.
            refetchInterval: (query) =>
                query.state.data?.some(
                    (resource) =>
                        resource.bucketStatus === "provisioning" ||
                        resource.bucketStatus === "deleting" ||
                        resource.sandboxStatus === "provisioning" ||
                        resource.sandboxStatus === "destroying",
                )
                    ? 2_000
                    : false,
        }),
    );

    const graphQuery = createQuery(() =>
        orpc.resources.getProjectGraph.queryOptions({
            input: { projectId, environmentId },
            enabled: projectId.length > 0,
        }),
    );

    // A finished job adds or removes resources (a destroyed sandbox leaves its volume card), and
    // a card is drawn from the graph, so the graph follows the list's membership.
    const resourceIds = $derived(
        resourcesQuery.data?.map((resource) => resource.id).join(","),
    );

    let seenScope: string | undefined;

    let seenIds: string | undefined;

    $effect(() => {
        const scope = `${projectId}:${environmentId ?? ""}`;

        if (seenScope !== scope) {
            seenScope = scope;
            seenIds = resourceIds;

            return;
        }

        if (
            seenIds !== undefined &&
            resourceIds !== undefined &&
            resourceIds !== seenIds
        )
            void queryClient.invalidateQueries({
                queryKey: orpc.resources.getProjectGraph.queryKey({
                    input: { projectId, environmentId },
                }),
            });

        seenIds = resourceIds;
    });

    // Links to a card name only its project, so one in another environment opens that one.
    const nodeId = $derived(
        page.url.searchParams.get("node")?.split(":")[0],
    );

    const linkedQuery = createQuery(() =>
        orpc.resources.getResource.queryOptions({
            input: { projectId, resourceId: nodeId ?? "" },
            enabled:
                nodeId !== undefined &&
                resourcesQuery.isSuccess &&
                !resourcesQuery.data.some(
                    (resource) => resource.id === nodeId,
                ),
            retry: false,
        }),
    );

    $effect(() => {
        const linked = linkedQuery.data?.environmentId;

        if (linked && linked !== (environmentId ?? projectId))
            environment.current =
                linked === projectId ? null : linked;
    });

    const groupsQuery = createQuery(() =>
        orpc.resources.listGroups.queryOptions({
            input: { projectId, environmentId },
            enabled: projectId.length > 0,
        }),
    );

    // Read every query's status and data on each run, like the project page does. Short-circuiting
    // on `.data` left the canvas on its skeleton after some fresh loads, with every query done.
    const loaded = $derived.by(() => {
        const ready = [
            projectQuery,
            resourcesQuery,
            graphQuery,
            groupsQuery,
        ].map((query) => query.isSuccess);

        const project = projectQuery.data;
        const resources = resourcesQuery.data;
        const graph = graphQuery.data;
        const groups = groupsQuery.data;

        return ready.every(Boolean) &&
            project &&
            resources &&
            graph &&
            groups
            ? { project, resources, graph, groups }
            : undefined;
    });

    const error = $derived(
        projectQuery.error ??
            resourcesQuery.error ??
            graphQuery.error ??
            groupsQuery.error,
    );

    const watchToast = streamErrorToast();

    // A deploy anywhere in the organization sends an event per step, each reloading the canvas.
    const REFRESH_INTERVAL_MS = 1000;

    onMount(() => {
        let refreshTimer: ReturnType<typeof setTimeout> | undefined;

        const refresh = () => {
            refreshTimer = undefined;

            if (!projectId) return;

            void queryClient.invalidateQueries({
                queryKey: orpc.resources.listResources.queryKey({
                    input: { projectId, environmentId },
                }),
            });
            void queryClient.invalidateQueries({
                queryKey: orpc.resources.getProjectGraph.queryKey({
                    input: { projectId, environmentId },
                }),
            });
            void queryClient.invalidateQueries({
                queryKey: orpc.cluster.listAllDeployments.key({
                    input: { projectId },
                }),
            });

            for (const resource of resourcesQuery.data ?? []) {
                void queryClient.invalidateQueries({
                    queryKey: orpc.cluster.listAllDeployments.key({
                        input: { resourceId: resource.id },
                    }),
                });
            }

            void queryClient.invalidateQueries({
                queryKey: orpc.projects.listActivity.key({
                    input: { projectId },
                }),
            });
        };

        // A finished deployment can change both status and the deployed Compose services.
        const stop = subscribeToStream(
            (signal) =>
                watchToast.connected(
                    client.cluster.watchDeployments(undefined, {
                        signal,
                    }),
                ),
            () => {
                watchToast.clear();
                refreshTimer ??= setTimeout(
                    refresh,
                    REFRESH_INTERVAL_MS,
                );
            },
            (streamError, reconnecting) =>
                watchToast.show(streamError, reconnecting),
        );

        return () => {
            stop();
            clearTimeout(refreshTimer);
            watchToast.clear();
        };
    });
</script>

<svelte:head>
    <title>
        {projectQuery.data?.name ?? "Project"} canvas / Clowder
    </title>
</svelte:head>

<!-- Fills the shell's card. -->
<div class="flex min-h-0 flex-1 flex-col">
    {#if error}
        <Alert variant="error" class="mx-3 mt-3 w-auto">
            <AlertDescription>
                Unable to load the canvas: {error.message}
            </AlertDescription>
        </Alert>
    {:else}
        <div class="relative min-h-0 flex-1 overflow-hidden">
            {#if loaded}
                {#key projectId}
                    <ProjectCanvas
                        {projectId}
                        clusterId={loaded.project.clusterId}
                        kubernetes={loaded.project.clusterKind ===
                            "kubernetes"}
                        capabilities={loaded.project
                            .clusterCapabilities}
                        isInternal={loaded.project.isInternal ===
                            true}
                        resources={loaded.resources}
                        graph={loaded.graph.resources}
                        groups={loaded.groups}
                        databaseAccess={loaded.graph.databaseAccess}
                        logos={loaded.graph.logos}
                        layout={loaded.project.canvasLayout ?? {}}
                    />
                {/key}
            {:else}
                <!-- The exact SVG Svelte Flow draws for project-canvas's dots (gap 24, size 0.6, default #91919a), behind one card shaped like card-node. -->
                <div
                    class="relative flex size-full items-center justify-center"
                >
                    <svg
                        class="absolute inset-0 size-full"
                        aria-hidden="true"
                    >
                        <pattern
                            id="canvas-loading-dots"
                            width="24"
                            height="24"
                            patternUnits="userSpaceOnUse"
                            patternTransform="translate(-0.3,-0.3)"
                        >
                            <circle
                                cx="0.3"
                                cy="0.3"
                                r="0.3"
                                fill="#91919a"
                            />
                        </pattern>
                        <rect
                            width="100%"
                            height="100%"
                            fill="url(#canvas-loading-dots)"
                        />
                    </svg>
                    <Skeleton
                        loading
                        label="Loading canvas"
                        class="relative"
                    >
                        <div
                            class="flex h-36 w-72 flex-col justify-between rounded-xl border border-foreground/14 bg-card p-6 shadow-xs/5"
                        >
                            <div class="flex items-start gap-3">
                                <span
                                    class="size-6 shrink-0 rounded-md"
                                ></span>
                                <div class="flex flex-col gap-1">
                                    <p
                                        class="w-fit text-base font-semibold"
                                    >
                                        Service name
                                    </p>
                                    <p class="w-fit text-sm">
                                        example.com
                                    </p>
                                </div>
                            </div>
                            <div
                                class="grid grid-cols-[24px_1fr] items-center gap-3"
                            >
                                <span
                                    class="mx-auto size-2 rounded-full"
                                ></span>
                                <p class="w-fit text-sm">Online</p>
                            </div>
                        </div>
                    </Skeleton>
                </div>
            {/if}
        </div>
    {/if}
</div>
