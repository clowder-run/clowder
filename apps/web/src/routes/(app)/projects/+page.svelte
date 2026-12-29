<script lang="ts">
    import ProjectOverviewCard from "$lib/components/home/project-overview-card.svelte";
    import CreateProjectDialog from "$lib/components/projects/create-project-dialog.svelte";
    import ProjectCard, {
        placeholderResources,
    } from "$lib/components/projects/project-card.svelte";
    import {
        Alert,
        AlertAction,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import {
        Empty,
        EmptyContent,
        EmptyDescription,
        EmptyHeader,
        EmptyMedia,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import {
        InputGroup,
        InputGroupAddon,
        InputGroupInput,
    } from "$lib/components/ui/input-group";
    import { Kbd, KbdGroup } from "$lib/components/ui/kbd";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Separator } from "$lib/components/ui/separator";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        segmentedControlItemVariants,
        segmentedControlRootClassName,
    } from "$lib/components/ui/tabs/segmented-control";
    import { orpc } from "$lib/api/orpc";
    import ArrowRight from "$lib/lunicons/ArrowRightIcon.svelte";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import ChevronDown from "$lib/lunicons/ChevronDownIcon.svelte";
    import FolderOpen from "$lib/lunicons/FolderOpenIcon.svelte";
    import LayoutGrid from "$lib/lunicons/LayoutGridIcon.svelte";
    import List from "$lib/lunicons/ListIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import Search from "$lib/lunicons/SearchIcon.svelte";
    import { createQuery } from "@tanstack/svelte-query";
    import {
        parseAsString,
        parseAsStringLiteral,
        useQueryStates,
    } from "nuqs-svelte";
    import { Debounced, watch } from "runed";
    import { useModKey } from "$lib/hooks/use-mod-key.svelte";
    import { onMount } from "svelte";

    const modKey = useModKey();

    const sortOptions = [
        { value: "recent", label: "Recent activity" },
        { value: "name", label: "Name" },
        { value: "created", label: "Date created" },
    ] as const;

    const viewOptions = [
        { value: "grid", label: "Grid view", icon: LayoutGrid },
        { value: "list", label: "List view", icon: List },
    ] as const;

    const params = useQueryStates(
        {
            dialog: parseAsString,
            q: parseAsString.withDefault(""),
            sort: parseAsStringLiteral([
                "recent",
                "name",
                "created",
            ]).withDefault("recent"),
            view: parseAsStringLiteral(["grid", "list"]).withDefault(
                "grid",
            ),
        },
        { shallow: true, scroll: false },
    );

    let search = $state(params.q.current);

    const debouncedSearch = new Debounced(() => search, 300);

    watch(
        () => debouncedSearch.current,
        (q) => {
            if (q !== params.q.current)
                void params.set({ q: q || null });
        },
    );

    watch(
        () => params.q.current,
        (q) => {
            if (q !== search) search = q;
        },
    );

    const projectsQuery = createQuery(() =>
        orpc.projects.listProjectOverviews.queryOptions(),
    );

    const all = $derived(projectsQuery.data ?? []);

    const clustersQuery = createQuery(() =>
        orpc.cluster.listClusters.queryOptions({
            input: {
                limit: 100,
                includeDiagnostics: false,
            },
            enabled: projectsQuery.isSuccess && all.length === 0,
            refetchInterval: (query) =>
                query.state.data?.items.some(
                    (cluster) =>
                        cluster.setup?.status === "queued" ||
                        cluster.setup?.status === "running",
                )
                    ? 3000
                    : false,
        }),
    );

    const clusters = $derived(clustersQuery.data?.items ?? []);

    const readyClusters = $derived(
        clusters.filter((cluster) => !cluster.setup),
    );

    const needsCluster = $derived(
        clustersQuery.isSuccess && clusters.length === 0,
    );

    const settingUpCluster = $derived(
        clustersQuery.isSuccess && readyClusters.length === 0
            ? (clusters.find((cluster) => cluster.setup) ?? null)
            : null,
    );

    // Starred projects lead, then Railway's chosen order.
    const projects = $derived.by(() => {
        const q = search.trim().toLowerCase();

        return all
            .filter(
                (project) =>
                    !q ||
                    [
                        project.name,
                        project.description ?? "",
                        ...project.resources.map(
                            (resource) => resource.name,
                        ),
                    ].some((value) =>
                        value.toLowerCase().includes(q),
                    ),
            )
            .toSorted((a, b) => {
                if (a.favorite !== b.favorite)
                    return a.favorite ? -1 : 1;

                if (params.sort.current === "name")
                    return a.name.localeCompare(b.name);

                if (params.sort.current === "created")
                    return (
                        new Date(b.createdAt).getTime() -
                        new Date(a.createdAt).getTime()
                    );

                return (
                    new Date(b.lastActivityAt).getTime() -
                    new Date(a.lastActivityAt).getTime()
                );
            });
    });

    const listClass = $derived(
        params.view.current === "list"
            ? "flex flex-col gap-2"
            : "grid gap-4 sm:grid-cols-2 lg:grid-cols-3",
    );

    let ready = $state(false);

    useHeaderActions(projectActions);

    onMount(() => {
        ready = true;

        return () => {
            ready = false;
        };
    });

    function openCreate() {
        void params.set({ dialog: "create-project" });
    }
</script>

<svelte:head><title>Projects / Clowder</title></svelte:head>

{#snippet projectActions()}
    <div
        class="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2"
    >
        <InputGroup class="w-40 sm:w-64">
            <InputGroupInput
                type="search"
                bind:value={search}
                placeholder="Search projects…"
                aria-label="Search projects"
            />
            <InputGroupAddon align="inline-start">
                <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupAddon
                align="inline-end"
                class="hidden sm:flex"
            >
                <KbdGroup>
                    <Kbd>{modKey.current}</Kbd>
                    <Kbd>K</Kbd>
                </KbdGroup>
            </InputGroupAddon>
        </InputGroup>
        <Button
            size="sm"
            disabled={!ready}
            onclick={openCreate}
            aria-label="Create project"
        >
            <Plus class="size-4" aria-hidden="true" />
            <span class="max-sm:hidden">Create project</span>
        </Button>
    </div>
{/snippet}

<div class="mx-auto w-full max-w-6xl space-y-6 pt-6">
    <!-- The breadcrumb shows the title; actions live in the shared page header. -->
    <h1 class="sr-only">Projects</h1>

    <div class="flex flex-wrap items-center justify-between gap-3">
        <div
            class="flex items-center gap-3 text-sm text-muted-foreground"
        >
            <p class="flex items-center gap-2">
                <LayoutGrid class="size-4" aria-hidden="true" />
                <span class="text-foreground tabular-nums">
                    {all.length}
                    {all.length === 1 ? "Project" : "Projects"}
                </span>
            </p>
            <Separator orientation="vertical" class="h-5" />
            <Menu>
                <MenuTrigger
                    class={buttonVariants({
                        variant: "ghost",
                        size: "sm",
                        class: "-ms-2 font-normal text-muted-foreground data-popup-open:bg-accent",
                    })}
                >
                    <span class="max-sm:sr-only">Sort by:</span>
                    {sortOptions.find(
                        (option) =>
                            option.value === params.sort.current,
                    )?.label}
                    <ChevronDown
                        class="size-3.5"
                        aria-hidden="true"
                    />
                </MenuTrigger>
                <MenuPopup align="start" class="min-w-44">
                    {#each sortOptions as option (option.value)}
                        <MenuItem
                            onclick={() =>
                                void params.set({
                                    sort:
                                        option.value === "recent"
                                            ? null
                                            : option.value,
                                })}
                        >
                            <span class="flex-1">{option.label}</span>
                            {#if params.sort.current === option.value}
                                <Check
                                    class="size-4"
                                    aria-hidden="true"
                                />
                            {/if}
                        </MenuItem>
                    {/each}
                </MenuPopup>
            </Menu>
        </div>
        <div class={segmentedControlRootClassName} aria-label="View">
            {#each viewOptions as option (option.value)}
                <button
                    type="button"
                    class={segmentedControlItemVariants({
                        size: "sm",
                        state: "checked",
                    })}
                    data-checked={params.view.current ===
                        option.value || undefined}
                    aria-pressed={params.view.current ===
                        option.value}
                    aria-label={option.label}
                    onclick={() =>
                        void params.set({
                            view:
                                option.value === "grid"
                                    ? null
                                    : option.value,
                        })}
                >
                    <option.icon aria-hidden="true" />
                </button>
            {/each}
        </div>
    </div>

    {#if projectsQuery.isPending}
        <Skeleton loading label="Loading projects">
            <ul class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {#each { length: 3 }, index (index)}
                    <li>
                        <ProjectCard
                            name="Project workspace"
                            resources={placeholderResources}
                        />
                    </li>
                {/each}
            </ul>
        </Skeleton>
    {:else if projectsQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load projects: {projectsQuery.error.message}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="outline"
                    loading={projectsQuery.isFetching}
                    onclick={() => projectsQuery.refetch()}
                >
                    Retry
                </Button>
            </AlertAction>
        </Alert>
    {:else if all.length === 0}
        <Empty framed>
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <FolderOpen aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No projects yet</EmptyTitle>
                <EmptyDescription>
                    {settingUpCluster
                        ? settingUpCluster.setup?.status === "failed"
                            ? "Cluster setup failed. Review the logs and retry setup before creating your first project."
                            : settingUpCluster.setup?.status ===
                                "pending"
                              ? "Your server is waiting for SSH key authorization. Finish setting it up before creating your first project."
                              : "Your cluster is being set up. Once it's ready, create your first project."
                        : !needsCluster
                          ? "Create your first project to get started."
                          : "Projects run on a cluster. Connect one first, then create your project."}
                </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
                {#if settingUpCluster}
                    <Button
                        size="sm"
                        href={settingUpCluster.setup?.deploymentId
                            ? `/deployments/${settingUpCluster.setup.deploymentId}`
                            : `/clusters?dialog=provision&clusterId=${settingUpCluster.id}`}
                    >
                        {settingUpCluster.setup?.status === "failed"
                            ? "View failed setup"
                            : settingUpCluster.setup?.deploymentId
                              ? "View cluster setup"
                              : "Continue cluster setup"}
                        <ArrowRight
                            class="size-4"
                            aria-hidden="true"
                        />
                    </Button>
                {:else if needsCluster}
                    <Button
                        size="sm"
                        href="/clusters?dialog=create-cluster&source=connect&next={encodeURIComponent(
                            '/projects?dialog=create-project',
                        )}"
                    >
                        <Plus class="size-4" aria-hidden="true" />
                        Connect a cluster
                    </Button>
                {:else}
                    <Button
                        size="sm"
                        disabled={!ready}
                        onclick={openCreate}
                    >
                        <Plus class="size-4" aria-hidden="true" />
                        Create project
                    </Button>
                {/if}
            </EmptyContent>
        </Empty>
    {:else if projects.length === 0}
        <p
            class="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground"
        >
            No projects match "{search}".
        </p>
    {:else}
        <ul class={listClass}>
            {#each projects as project (project.id)}
                <li class="min-w-0">
                    <ProjectOverviewCard
                        {project}
                        layout={params.view.current}
                    />
                </li>
            {/each}
        </ul>
    {/if}
</div>

<CreateProjectDialog
    bind:open={
        () => params.dialog.current === "create-project",
        (open) => {
            if (
                ready &&
                !open &&
                params.dialog.current === "create-project"
            )
                void params.set({ dialog: null });
        }
    }
/>
