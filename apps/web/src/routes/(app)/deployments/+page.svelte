<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import DeploymentRow from "$lib/components/deployments/deployment-row.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertAction,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import DataPagination from "$lib/components/ui/data-table/data-pagination.svelte";
    import {
        Empty,
        EmptyContent,
        EmptyHeader,
        EmptyMedia,
        EmptyTitle,
    } from "$lib/components/ui/empty";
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
    import {
        type DeploymentItem,
        groupByDay,
        placeholderDeployment,
    } from "$lib/deployments/list";
    import { useLiveDeployments } from "$lib/deployments/live-list.svelte";
    import {
        deploymentStatusLabel,
        isActiveDeploymentStatus,
    } from "$lib/deployments/status";
    import {
        listPageSize,
        pageParser,
    } from "$lib/params/query-params";
    import {
        createQuery,
        keepPreviousData,
    } from "@tanstack/svelte-query";
    import {
        parseAsString,
        parseAsStringLiteral,
        useQueryStates,
    } from "nuqs-svelte";
    import Rocket from "$lib/lunicons/RocketIcon.svelte";

    const statuses = [
        "queued",
        "running",
        "ready",
        "failed",
        "cancelled",
    ] as const;

    const statusItems = [
        { value: "all", label: "All statuses" },
        ...statuses.map((status) => ({
            value: status,
            label: deploymentStatusLabel(status),
        })),
    ];

    const params = useQueryStates(
        {
            project: parseAsString,
            status: parseAsStringLiteral(statuses),
            page: pageParser,
        },
        { shallow: true, scroll: false, history: "push" },
    );

    const projectsQuery = createQuery(() =>
        orpc.projects.listProjects.queryOptions(),
    );

    const projectItems = $derived([
        { value: "all", label: "All projects" },
        ...(projectsQuery.data ?? []).map((project) => ({
            value: project.id,
            label: project.name,
        })),
    ]);

    const deploymentsQuery = createQuery(() =>
        orpc.cluster.listAllDeployments.queryOptions({
            input: {
                projectId: params.project.current ?? undefined,
                status: params.status.current ?? undefined,
                limit: listPageSize,
                offset: (params.page.current - 1) * listPageSize,
            },
            placeholderData: keepPreviousData,
        }),
    );

    const live = useLiveDeployments(undefined, () =>
        (deploymentsQuery.data?.items ?? []).some((item) =>
            isActiveDeploymentStatus(item.status),
        ),
    );

    const days = $derived(
        groupByDay(deploymentsQuery.data?.items ?? [], live.now),
    );

    const narrowed = $derived(
        params.project.current !== null ||
            params.status.current !== null ||
            params.page.current > 1,
    );

    useHeaderActions(filters);
</script>

<svelte:head><title>Deployments / Clowder</title></svelte:head>

{#snippet filter(
    label: string,
    items: { value: string; label: string }[],
    value: string | null,
    onchange: (value: string | null) => void,
)}
    <Select
        {items}
        bind:value={
            () => value ?? "all",
            (next) => onchange(next === "all" ? null : next)
        }
    >
        <SelectTrigger
            size="sm"
            class="w-36 min-w-0"
            aria-label={label}
        >
            <SelectValue />
        </SelectTrigger>
        <SelectContent>
            {#each items as item (item.value)}
                <SelectItem value={item.value} label={item.label}>
                    {item.label}
                </SelectItem>
            {/each}
        </SelectContent>
    </Select>
{/snippet}

{#snippet filters()}
    <div class="flex min-w-0 gap-2">
        {@render filter(
            "Filter by project",
            projectItems,
            params.project.current,
            (project) => void params.set({ project, page: null }),
        )}
        {@render filter(
            "Filter by status",
            statusItems,
            params.status.current,
            (value) =>
                void params.set({
                    status:
                        statuses.find((status) => status === value) ??
                        null,
                    page: null,
                }),
        )}
    </div>
{/snippet}

{#snippet list(day: string, items: DeploymentItem[], loading = false)}
    <Frame>
        <FrameHeader class="py-3">
            <FrameTitle><h2>{day}</h2></FrameTitle>
        </FrameHeader>
        <FramePanel class="overflow-hidden p-0">
            <Skeleton {loading} label="Loading deployments">
                <ul class="divide-y">
                    {#each items as deployment (deployment.id)}
                        <DeploymentRow {deployment} now={live.now} />
                    {/each}
                </ul>
            </Skeleton>
        </FramePanel>
    </Frame>
{/snippet}

<div
    class={[
        "mx-auto w-full max-w-7xl space-y-4 pt-6 transition-opacity",
        deploymentsQuery.isPlaceholderData && "opacity-60",
    ]}
    aria-busy={deploymentsQuery.isPlaceholderData}
>
    {#if deploymentsQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load deployments: {deploymentsQuery.error
                    .message}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="outline"
                    loading={deploymentsQuery.isFetching}
                    onclick={() => void deploymentsQuery.refetch()}
                >
                    Retry
                </Button>
            </AlertAction>
        </Alert>
    {:else if deploymentsQuery.isPending}
        {@render list(
            "Today",
            Array.from({ length: 10 }, (_, index) => ({
                ...placeholderDeployment,
                id: `placeholder-${index}`,
            })),
            true,
        )}
    {:else}
        {#each days as day (day.name)}
            {@render list(day.name, day.items)}
        {:else}
            <Empty framed>
                <EmptyHeader>
                    <EmptyMedia variant="icon">
                        <Rocket aria-hidden="true" />
                    </EmptyMedia>
                    <EmptyTitle>
                        {narrowed
                            ? "No deployments here"
                            : "No deployments yet"}
                    </EmptyTitle>
                </EmptyHeader>
                {#if narrowed}
                    <EmptyContent>
                        <Button
                            size="sm"
                            variant="outline"
                            onclick={() => void params.set(null)}
                        >
                            Show all deployments
                        </Button>
                    </EmptyContent>
                {/if}
            </Empty>
        {/each}

        <DataPagination
            bind:page={
                () => params.page.current,
                (page) => {
                    // Until a new filter's results arrive, the page count is still the old one's.
                    if (!deploymentsQuery.isPlaceholderData)
                        void params.set({ page });
                }
            }
            totalPages={Math.ceil(
                deploymentsQuery.data.total / listPageSize,
            )}
        />
    {/if}
</div>
