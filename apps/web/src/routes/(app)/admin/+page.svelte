<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import LazyView from "$lib/components/shared/lazy-view.svelte";
    import ChartSkeleton from "$lib/components/observability/chart-skeleton.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Empty,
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
    import { Separator } from "$lib/components/ui/separator";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        ToggleGroup,
        ToggleGroupItem,
    } from "$lib/components/ui/toggle-group";
    import { jobLabels } from "$lib/deployments/labels";
    import { ago, formatDurationMs } from "$lib/format";
    import { bytes, count, percent } from "$lib/observability";
    import {
        createQuery,
        keepPreviousData,
    } from "@tanstack/svelte-query";
    import { parseAsNumberLiteral, useQueryState } from "nuqs-svelte";
    import CheckCircle from "$lib/lunicons/CheckCircleIcon.svelte";

    let { data } = $props();

    const overviewQuery = createQuery(() =>
        orpc.admin.overview.queryOptions({ refetchInterval: 30_000 }),
    );

    const ranges = [7, 30, 90] as const;

    const days = useQueryState(
        "days",
        parseAsNumberLiteral(ranges)
            .withDefault(30)
            .withOptions({ shallow: true, scroll: false }),
    );

    const activityQuery = createQuery(() =>
        orpc.admin.activity.queryOptions({
            input: { days: days.current },
            refetchInterval: 60_000,
            // Keeps the charts on screen while another range loads.
            placeholderData: keepPreviousData,
        }),
    );

    const activity = $derived(activityQuery.data);

    const daily = $derived(activity?.daily ?? []);

    const chartDays = $derived(daily.map(({ day }) => day));

    const sum = (values: number[]) =>
        values.reduce((total, value) => total + value, 0);

    const deploymentSeries = $derived([
        {
            label: "Succeeded",
            color: "var(--success)",
            values: daily.map(({ ready }) => ready),
        },
        {
            label: "Failed",
            color: "var(--destructive)",
            values: daily.map(({ failed }) => failed),
        },
    ]);

    const signups = $derived(daily.map(({ signups }) => signups));

    const activePeople = $derived(
        daily.map(({ activePeople }) => activePeople),
    );

    const succeeded = $derived(sum(daily.map(({ ready }) => ready)));

    const deployed = $derived(
        succeeded + sum(daily.map(({ failed }) => failed)),
    );

    const releaseQuery = createQuery(() =>
        orpc.admin.latestRelease.queryOptions(),
    );

    const overview = $derived(overviewQuery.data);

    // Compared as versions, so a build newer than the latest release isn't told to update.
    const update = $derived(
        releaseQuery.data &&
            releaseQuery.data.version.localeCompare(
                __APP_VERSION__,
                "en",
                { numeric: true },
            ) > 0
            ? releaseQuery.data
            : undefined,
    );

    type Overview = NonNullable<typeof overview>;

    // Stand-in values that give the skeleton the real shape.
    const placeholder: Overview = {
        counts: {
            users: 10,
            organizations: 10,
            clusters: 10,
            resources: 10,
        },
        troubled: [],
        troubledClusters: [],
        workerRunning: true,
        cache: "connected",
        postgres: { version: "18.1", bytes: 100_000_000 },
    };

    const stats = [
        { label: "Users", count: "users", href: "/admin/users" },
        {
            label: "Organizations",
            count: "organizations",
            href: "/admin/organizations",
        },
        {
            label: "Clusters",
            count: "clusters",
            href: "/admin/organizations",
        },
        {
            label: "Resources",
            count: "resources",
            href: "/admin/organizations",
        },
    ] as const;

    const cacheBadges = {
        connected: { variant: "success", label: "Connected" },
        unreachable: { variant: "error", label: "Unreachable" },
        unused: { variant: "secondary", label: "Not used" },
    } as const;

    const clusterBadges = {
        degraded: { variant: "warning", label: "Degraded" },
        unreachable: { variant: "error", label: "Unreachable" },
    } as const;

    const deploymentBadges = {
        stuck: { variant: "warning", label: "Stuck in queue" },
        failed: { variant: "error", label: "Failed" },
    } as const;

    type TroubleBadge =
        | (typeof clusterBadges)[keyof typeof clusterBadges]
        | (typeof deploymentBadges)[keyof typeof deploymentBadges];

    // Pages of a cluster or deployment only open in the organization it belongs to.
    const hrefIn = (organizationId: string, href: string) =>
        organizationId === data.activeOrganizationId
            ? href
            : undefined;

    // Clusters first: one that's down is often why its deployments failed.
    const trouble = $derived([
        ...(overview?.troubledClusters ?? []).map((cluster) => ({
            id: cluster.id,
            title: cluster.name,
            place: cluster.organizationName,
            badge: clusterBadges[cluster.problem],
            at: new Date(cluster.at),
            href: hrefIn(
                cluster.organizationId,
                `/clusters/${cluster.id}`,
            ),
        })),
        ...(overview?.troubled ?? []).map((item) => ({
            id: item.id,
            title:
                item.resourceName ??
                jobLabels.get(item.name) ??
                item.name,
            place: `${item.organizationName} · ${item.clusterName}`,
            badge: deploymentBadges[
                item.status === "queued" ? "stuck" : "failed"
            ],
            at: item.createdAt,
            href: hrefIn(
                item.organizationId,
                `/deployments/${item.id}`,
            ),
        })),
    ]);

    useHeaderActions(rangePicker);
</script>

<svelte:head><title>Admin / Clowder</title></svelte:head>

{#snippet rangePicker()}
    <ToggleGroup
        variant="outline"
        size="sm"
        aria-label="Time range of the charts"
        value={[String(days.current)]}
        onValueChange={(next) => {
            // Pressing the active button clears the group; keep the current range then.
            const picked = ranges.find(
                (range) => String(range) === next[0],
            );

            if (picked) days.current = picked;
        }}
    >
        {#each ranges as range (range)}
            <ToggleGroupItem
                value={String(range)}
                aria-label={`Last ${range} days`}
            >
                {range}d
            </ToggleGroupItem>
        {/each}
    </ToggleGroup>
{/snippet}

{#snippet chartFrame(
    title: string,
    summary: string,
    series: { label: string; color: string; values: number[] }[],
    className?: string,
)}
    <Frame class={className}>
        <FrameHeader
            class="flex-row flex-wrap items-center justify-between gap-x-4 gap-y-1"
        >
            <FrameTitle><h2>{title}</h2></FrameTitle>
            {#if activity}
                <span
                    class="text-sm text-muted-foreground tabular-nums"
                >
                    {summary}
                </span>
            {/if}
        </FrameHeader>
        <FramePanel class="flex-1">
            {#if activity}
                <LazyView
                    load={() =>
                        import("$lib/components/admin/daily-chart.svelte")}
                >
                    {#snippet children(DailyChart)}
                        <DailyChart
                            label={`${title} per day, last ${daily.length} days: ${summary}`}
                            days={chartDays}
                            {series}
                        />
                    {/snippet}
                    {#snippet pending()}
                        <!-- As tall as the chart. -->
                        <div class="h-40 sm:h-48"></div>
                    {/snippet}
                </LazyView>
                {#if series.length > 1}
                    <ul
                        class="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs"
                    >
                        {#each series as item (item.label)}
                            <li class="flex items-center gap-1.5">
                                <span
                                    class="size-2 rounded-full"
                                    style:background={item.color}
                                    aria-hidden="true"
                                ></span>
                                <span class="text-muted-foreground">
                                    {item.label}
                                </span>
                                <span
                                    class="font-medium tabular-nums"
                                >
                                    {count(sum(item.values))}
                                </span>
                            </li>
                        {/each}
                    </ul>
                {/if}
            {:else if activityQuery.isPending}
                <ChartSkeleton
                    label={`Loading ${title.toLowerCase()}`}
                    legend={series.length > 1}
                />
            {/if}
        </FramePanel>
    </Frame>
{/snippet}

{#snippet busiestRow(
    name: string,
    deployments: number,
    failed: number,
    most: number,
)}
    <div class="space-y-2 p-3">
        <div
            class="flex items-baseline justify-between gap-3 text-sm"
        >
            <a
                href={`/admin/organizations?q=${encodeURIComponent(name)}`}
                class="min-w-0 truncate font-medium hover:underline"
            >
                {name}
            </a>
            <span class="shrink-0 text-muted-foreground tabular-nums">
                {count(deployments)}{failed
                    ? ` · ${count(failed)} failed`
                    : ""}
            </span>
        </div>
        <div
            class="h-1.5 overflow-hidden rounded-full bg-muted"
            aria-hidden="true"
        >
            <div
                class="h-full rounded-full bg-chart-1"
                style:width={`${(100 * deployments) / most}%`}
            ></div>
        </div>
    </div>
{/snippet}

{#snippet troubleRow(
    title: string,
    place: string,
    badge: TroubleBadge,
    createdAt: Date,
    href?: string,
)}
    <div class="flex min-w-0 items-center gap-3 p-3">
        <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium leading-5">
                {#if href}
                    <a {href} class="hover:underline">{title}</a>
                {:else}
                    {title}
                {/if}
            </p>
            <p
                class="mt-1 truncate text-xs leading-5 text-muted-foreground"
            >
                {place}
            </p>
        </div>
        <Badge variant={badge.variant}>{badge.label}</Badge>
        <time
            class="text-xs whitespace-nowrap text-muted-foreground"
            datetime={createdAt.toISOString()}
        >
            {ago(createdAt, Date.now())}
        </time>
    </div>
{/snippet}

{#snippet totals(counts: Overview["counts"])}
    <div
        class="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border md:grid-cols-4"
    >
        {#each stats as stat (stat.label)}
            <a
                href={stat.href}
                class="flex items-baseline justify-between gap-2 bg-card px-4 py-3 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground"
            >
                {stat.label}
                <span
                    class="text-lg font-semibold tabular-nums text-foreground"
                >
                    {counts[stat.count]}
                </span>
            </a>
        {/each}
    </div>
{/snippet}

{#snippet status(instance: Overview)}
    <dl
        class="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-3 text-sm [&>dd]:justify-self-end [&>dt]:text-muted-foreground"
    >
        <dt>Version</dt>
        <dd class="flex items-center gap-2">
            {#if update}
                <a
                    href={update.url}
                    target="_blank"
                    rel="noopener"
                    class="underline underline-offset-4"
                >
                    Update to {update.version}
                </a>
            {/if}
            {__APP_VERSION__}
        </dd>
        <dt>Worker</dt>
        <dd>
            <Badge
                variant={instance.workerRunning ? "success" : "error"}
            >
                {instance.workerRunning ? "Running" : "Not running"}
            </Badge>
        </dd>
        <dt>Dragonfly</dt>
        <dd>
            <Badge variant={cacheBadges[instance.cache].variant}>
                {cacheBadges[instance.cache].label}
            </Badge>
        </dd>
        <dt>PostgreSQL</dt>
        <dd>{instance.postgres.version}</dd>
        <dt>Database size</dt>
        <dd class="tabular-nums">{bytes(instance.postgres.bytes)}</dd>
    </dl>
{/snippet}

<div class="w-full space-y-6 pt-6">
    {#each [overviewQuery.error, activityQuery.error] as error, index (index)}
        {#if error}
            <Alert variant="error">
                <AlertDescription>{error.message}</AlertDescription>
            </Alert>
        {/if}
    {/each}

    {#if overview}
        {@render totals(overview.counts)}
    {:else if overviewQuery.isPending}
        <Skeleton loading label="Loading totals">
            {@render totals(placeholder.counts)}
        </Skeleton>
    {/if}

    <div class="grid gap-6 lg:grid-cols-3">
        {@render chartFrame(
            "Deployments",
            deployed
                ? [
                      `${percent((100 * succeeded) / deployed)} succeeded`,
                      ...(activity?.medianDeployMs == null
                          ? []
                          : [
                                `usually takes ${formatDurationMs(activity.medianDeployMs)}`,
                            ]),
                  ].join(" · ")
                : "None yet",
            deploymentSeries,
            "lg:col-span-2",
        )}

        <Frame>
            <FrameHeader>
                <FrameTitle><h2>Instance</h2></FrameTitle>
            </FrameHeader>
            <FramePanel class="flex-1">
                {#if overview}
                    {@render status(overview)}
                {:else if overviewQuery.isPending}
                    <Skeleton loading label="Loading instance status">
                        {@render status(placeholder)}
                    </Skeleton>
                {/if}
            </FramePanel>
        </Frame>

        <Frame class="lg:col-span-2">
            <FrameHeader>
                <FrameTitle><h2>Needs attention</h2></FrameTitle>
            </FrameHeader>
            <FramePanel class="max-h-96 flex-1 overflow-y-auto p-0">
                {#if overviewQuery.isPending}
                    <Skeleton
                        loading
                        count={4}
                        gap={1}
                        label="Loading what needs attention"
                    >
                        {@render troubleRow(
                            "Resource name",
                            "Organization · cluster",
                            deploymentBadges.failed,
                            new Date(),
                        )}
                    </Skeleton>
                {:else if trouble.length}
                    <ul>
                        {#each trouble as item, index (item.id)}
                            <li class="min-w-0">
                                {#if index > 0}<Separator />{/if}
                                {@render troubleRow(
                                    item.title,
                                    item.place,
                                    item.badge,
                                    item.at,
                                    item.href,
                                )}
                            </li>
                        {/each}
                    </ul>
                {:else if overview}
                    <Empty>
                        <EmptyHeader>
                            <EmptyMedia variant="icon">
                                <CheckCircle aria-hidden="true" />
                            </EmptyMedia>
                            <EmptyTitle>
                                Nothing needs attention
                            </EmptyTitle>
                        </EmptyHeader>
                    </Empty>
                {/if}
            </FramePanel>
        </Frame>

        <Frame>
            <FrameHeader
                class="flex-row items-center justify-between gap-4"
            >
                <FrameTitle>
                    <h2>Busiest organizations</h2>
                </FrameTitle>
                <span class="text-sm text-muted-foreground">
                    Deployments
                </span>
            </FrameHeader>
            <FramePanel class="flex-1 overflow-hidden p-0">
                {#if activity?.busiest.length}
                    <ol>
                        {#each activity.busiest as item, index (item.id)}
                            <li>
                                {#if index > 0}<Separator />{/if}
                                {@render busiestRow(
                                    item.name,
                                    item.deployments,
                                    item.failed,
                                    activity.busiest[0]!.deployments,
                                )}
                            </li>
                        {/each}
                    </ol>
                {:else if activity}
                    <Empty>
                        <EmptyHeader>
                            <EmptyTitle>
                                No deployments yet
                            </EmptyTitle>
                        </EmptyHeader>
                    </Empty>
                {:else if activityQuery.isPending}
                    <Skeleton
                        loading
                        count={5}
                        gap={1}
                        label="Loading busiest organizations"
                    >
                        {@render busiestRow(
                            "Organization",
                            10,
                            0,
                            10,
                        )}
                    </Skeleton>
                {/if}
            </FramePanel>
        </Frame>
    </div>

    <div class="grid gap-6 lg:grid-cols-2">
        {@render chartFrame(
            "New users",
            `${count(sum(signups))} joined`,
            [
                {
                    label: "New users",
                    color: "var(--chart-1)",
                    values: signups,
                },
            ],
        )}
        {@render chartFrame(
            "Active users",
            `${count(Math.max(0, ...activePeople))} on the busiest day`,
            [
                {
                    label: "Changed something",
                    color: "var(--chart-1)",
                    values: activePeople,
                },
            ],
        )}
    </div>
</div>
