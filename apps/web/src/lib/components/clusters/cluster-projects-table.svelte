<!-- The projects on a cluster, where each runs and what it uses. -->
<script lang="ts">
    import { isForbidden } from "$lib/api/errors";
    import { projectHref } from "$lib/api/hrefs";
    import { orpc } from "$lib/api/orpc";
    import ResourceTile from "$lib/components/projects/resource-tile.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
    } from "$lib/components/ui/empty";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import { ago } from "$lib/format";
    import { bytes, type ServiceRow } from "$lib/observability";
    import { createQuery } from "@tanstack/svelte-query";
    import Cube from "$lib/lunicons/CubeIcon.svelte";
    import Folder from "$lib/lunicons/FolderOpenIcon.svelte";
    import HardDrives from "$lib/lunicons/ServerIcon.svelte";
    import Memory from "$lib/lunicons/MemoryIcon.svelte";
    import Rocket from "$lib/lunicons/RocketIcon.svelte";

    let {
        clusterId,
        services,
        pending,
    }: {
        clusterId: string;
        /** Null while the cluster's monitoring doesn't run, which is what tells where they are. */
        services: ServiceRow[] | null;
        pending: boolean;
    } = $props();

    // Shared with Home and the projects page.
    const query = createQuery(() =>
        orpc.projects.listProjectOverviews.queryOptions(),
    );

    const now = Date.now();

    // The rest are counted, so a big project keeps its row one line high.
    const MAX_TILES = 5;

    /** The machines a row names, up to three or fewer when their names are long. */
    function named(machines: string[]) {
        const names = machines.slice(0, 3);

        while (names.length > 1 && names.join("").length > 20)
            names.pop();

        return names;
    }

    function latest(dates: (Date | null)[]) {
        const times = dates.flatMap((date) => date?.getTime() ?? []);

        return times.length ? new Date(Math.max(...times)) : null;
    }

    const projects = $derived(
        (query.data ?? []).flatMap((project) => {
            if (project.clusterId !== clusterId) return [];

            const running = (services ?? []).filter(
                ({ resource }) => resource?.projectId === project.id,
            );

            const memory = running.flatMap(
                (service) => service.memory ?? [],
            );

            return [
                {
                    ...project,
                    machines: [
                        ...new Set(
                            running.flatMap(
                                (service) => service.machines,
                            ),
                        ),
                    ].toSorted(),
                    memory: memory.length
                        ? memory.reduce((sum, value) => sum + value)
                        : null,
                    deployedAt: latest(
                        project.resources.map(
                            ({ deployedAt }) => deployedAt,
                        ),
                    ),
                },
            ];
        }),
    );

    const columns = $derived([
        { label: "Project", icon: Folder },
        { label: "Resources", icon: Cube },
        ...(services
            ? [
                  { label: "Runs on", icon: HardDrives },
                  { label: "Memory", icon: Memory },
              ]
            : []),
        { label: "Deployed", icon: Rocket },
    ]);
</script>

<!-- Members who can't see projects get no table rather than an error. -->
{#if !isForbidden(query.error)}
    <Frame class="min-w-0">
        <FrameHeader class="flex-row items-center px-2.5 py-3">
            <FrameTitle class="flex items-center gap-2">
                Projects
                {#if query.isSuccess}
                    <Badge variant="secondary">
                        {projects.length}
                    </Badge>
                {/if}
            </FrameTitle>
        </FrameHeader>
        {#if query.isPending}
            <FramePanel class="p-0">
                <Skeleton loading label="Loading projects" count={3}>
                    <p class="flex h-12 items-center px-3.5 text-sm">
                        Project on this cluster
                    </p>
                </Skeleton>
            </FramePanel>
        {:else if query.isError}
            <Alert variant="error">
                <AlertDescription>
                    {query.error.message}
                </AlertDescription>
            </Alert>
        {:else if projects.length === 0}
            <FramePanel class="p-0">
                <Empty class="p-8 md:py-8">
                    <EmptyHeader>
                        <EmptyDescription>
                            No projects run on this cluster yet.
                        </EmptyDescription>
                    </EmptyHeader>
                </Empty>
            </FramePanel>
        {:else}
            <Table variant="card">
                <TableHeader>
                    <TableRow>
                        {#each columns as { label, icon: Icon } (label)}
                            <TableHead>
                                <span
                                    class="inline-flex items-center gap-1.5"
                                >
                                    <Icon
                                        class="size-3.5 opacity-70"
                                        aria-hidden="true"
                                    />
                                    {label}
                                </span>
                            </TableHead>
                        {/each}
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {#each projects as project (project.id)}
                        {@const extra =
                            project.resources.length - MAX_TILES}
                        {@const machines = named(project.machines)}
                        {@const elsewhere =
                            project.machines.length - machines.length}
                        <TableRow>
                            <TableCell
                                class="min-w-28 font-medium whitespace-normal @4xl:min-w-20"
                            >
                                <a
                                    class="line-clamp-1 leading-5 wrap-anywhere hover:underline"
                                    title={project.name}
                                    href={projectHref(project.id)}
                                >
                                    {project.name}
                                </a>
                            </TableCell>
                            <TableCell
                                class="in-data-[variant=card]:py-2.5"
                            >
                                <ul class="flex items-center gap-1">
                                    {#each project.resources.slice(0, MAX_TILES) as resource (resource.id)}
                                        <ResourceTile
                                            {resource}
                                            size="sm"
                                        />
                                    {/each}
                                    {#if extra > 0}
                                        <li
                                            class="ps-1 text-xs text-muted-foreground tabular-nums"
                                        >
                                            +{extra}
                                        </li>
                                    {/if}
                                </ul>
                            </TableCell>
                            {#if services}
                                <TableCell>
                                    <Skeleton
                                        loading={pending}
                                        label="Loading where {project.name} runs"
                                    >
                                        <span
                                            class="flex items-center gap-1"
                                            title={project.machines.join(
                                                ", ",
                                            )}
                                        >
                                            {#each machines as machine (machine)}
                                                <Badge
                                                    variant="secondary"
                                                >
                                                    {machine}
                                                </Badge>
                                            {:else}
                                                <span
                                                    class="text-muted-foreground"
                                                >
                                                    –
                                                </span>
                                            {/each}
                                            {#if elsewhere > 0}
                                                <span
                                                    class="text-xs text-muted-foreground tabular-nums"
                                                >
                                                    +{elsewhere}
                                                </span>
                                            {/if}
                                        </span>
                                    </Skeleton>
                                </TableCell>
                                <TableCell class="tabular-nums">
                                    <Skeleton
                                        loading={pending}
                                        label="Loading {project.name}'s memory"
                                    >
                                        {project.memory === null
                                            ? "–"
                                            : bytes(project.memory)}
                                    </Skeleton>
                                </TableCell>
                            {/if}
                            <TableCell class="text-muted-foreground">
                                {project.deployedAt
                                    ? ago(project.deployedAt, now)
                                    : "Never"}
                            </TableCell>
                        </TableRow>
                    {/each}
                </TableBody>
            </Table>
        {/if}
    </Frame>
{/if}
