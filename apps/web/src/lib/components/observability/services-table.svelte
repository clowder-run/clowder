<script lang="ts">
    import { resourceHref } from "$lib/api/hrefs";
    import { imageIcon } from "$lib/resources/image-icons";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { Input } from "$lib/components/ui/input";
    import {
        Meter,
        MeterIndicator,
        MeterTrack,
    } from "$lib/components/ui/meter";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { Switch } from "$lib/components/ui/switch";
    import {
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import {
        Tooltip,
        TooltipPopup,
        TooltipProvider,
        TooltipTrigger,
    } from "$lib/components/ui/tooltip";
    import {
        bandwidth,
        bytes,
        containerHealth,
        containerLabel,
        containerRows,
        cores,
        percent,
        serviceHealth,
        usageLevel,
        type ContainerRow,
        type Health,
        type ServiceRow,
    } from "$lib/observability";
    import ArrowDown from "$lib/lunicons/ArrowDownIcon.svelte";
    import ArrowUp from "$lib/lunicons/ArrowUpIcon.svelte";
    import ChevronRight from "$lib/lunicons/ChevronRightIcon.svelte";
    import CheckCircle from "$lib/lunicons/CheckCircleIcon.svelte";
    import Cpu from "$lib/lunicons/CpuIcon.svelte";
    import Cube from "$lib/lunicons/CubeIcon.svelte";
    import HardDrives from "$lib/lunicons/ServerIcon.svelte";
    import Memory from "$lib/lunicons/MemoryIcon.svelte";
    import Pulse from "$lib/lunicons/ActivityIcon.svelte";
    import Stack from "$lib/lunicons/LayersIcon.svelte";
    import WarningCircle from "$lib/lunicons/AlertCircleIcon.svelte";
    import {
        createTable,
        filterFns,
        functionalUpdate,
        getCoreRowModel,
        getFilteredRowModel,
        getSortedRowModel,
        type ColumnDef,
        type SortingState,
    } from "@tanstack/table-core";
    import {
        createParser,
        parseAsBoolean,
        useQueryState,
    } from "nuqs-svelte";
    import { onDestroy } from "svelte";
    import { SvelteSet } from "svelte/reactivity";

    let {
        data,
        loading = false,
        search = $bindable(""),
        expandAll = false,
        oneMachine = false,
        hovered = $bindable(""),
    }: {
        data: ServiceRow[];
        loading?: boolean;
        search?: string;
        /** Always groups by service, with every service's containers shown. */
        expandAll?: boolean;
        /** Every row is on the same machine, so its cluster and machine columns are hidden. */
        oneMachine?: boolean;
        hovered?: string;
    } = $props();

    const sortColumns = [
        "name",
        "status",
        "clusterName",
        "machines",
        "cpu",
        "memory",
        "networkIn",
        "networkOut",
    ] as const;

    const numericColumns = [
        "cpu",
        "memory",
        "networkIn",
        "networkOut",
    ];

    const columnHints = new Map([
        [
            "cpu",
            "100% is one core. The bar is the share of the limit, or of machine cores when unlimited.",
        ],
        [
            "memory",
            "The bar is the share of the limit, or of machine memory when unlimited.",
        ],
    ]);

    const serializeSort = (state: SortingState) =>
        state.length
            ? state
                  .map(
                      ({ id, desc }) =>
                          `${id}.${desc ? "desc" : "asc"}`,
                  )
                  .join(",")
            : "none";

    const defaultSort: SortingState = [{ id: "cpu", desc: true }];

    // "cpu.desc,memory.asc" in the URL, so a reload or shared link keeps every sorted column;
    // "none" keeps a cleared sort from snapping back to the default.
    const sortParam = useQueryState(
        "servicesSort",
        createParser<SortingState>({
            parse(value) {
                if (value === "none") return [];

                const state: SortingState = [];

                for (const part of value.split(",")) {
                    const [id, direction] = part.split(".");

                    if (
                        !sortColumns.some(
                            (column) => column === id,
                        ) ||
                        (direction !== "asc" && direction !== "desc")
                    )
                        return null;

                    state.push({
                        id: id!,
                        desc: direction === "desc",
                    });
                }

                return state;
            },
            serialize: serializeSort,
            eq: (a, b) => serializeSort(a) === serializeSort(b),
        }).withOptions({ shallow: true, scroll: false }),
    );

    const grouped = useQueryState(
        "grouped",
        parseAsBoolean
            .withDefault(false)
            .withOptions({ shallow: true, scroll: false }),
    );

    // No param means the default, health-first order; an explicit "cpu.desc" sorts by CPU alone.
    const sorting = $derived(sortParam.current ?? defaultSort);

    let viewport = $state<HTMLDivElement>();

    function scrollToFirstRow() {
        viewport?.scrollTo({ top: 0 });
        const header = viewport?.querySelector("thead");

        // A header below the table's own top is stuck to the page, which then holds the scroll.
        if (
            viewport &&
            header &&
            header.getBoundingClientRect().top >
                viewport.getBoundingClientRect().top + 1
        )
            viewport.scrollIntoView({ block: "start" });
    }

    // Keys whose expansion differs from the default, so `expandAll` needs no per-row setup.
    const toggled = new SvelteSet<string>();

    const containers = $derived(!expandAll && !grouped.current);

    const rows = $derived(containers ? containerRows(data) : data);

    const noun = $derived(containers ? "container" : "service");

    const title = $derived(
        oneMachine || containers ? "Containers" : "Services",
    );

    function healthOf(row: ServiceRow) {
        const [container] = row.containers;

        return containers && container
            ? containerHealth(container, Date.now())
            : serviceHealth(row, Date.now());
    }

    const levelRank = { error: 0, warning: 1, ok: 2 };

    const columns: ColumnDef<ServiceRow>[] = $derived([
        {
            id: "name",
            accessorKey: "name",
            header: containers ? "Container" : "Service",
        },
        {
            id: "status",
            accessorFn: (row) => levelRank[healthOf(row).level],
            header: "Status",
        },
        {
            id: "clusterName",
            accessorKey: "clusterName",
            header: "Cluster",
            // Hidden there, and the same on every row.
            enableGlobalFilter: !oneMachine,
        },
        {
            id: "machines",
            accessorFn: (row) => row.machines.join(", "),
            header: "Machine",
            enableGlobalFilter: !oneMachine,
        },
        {
            id: "cpu",
            accessorFn: (row) => row.cpu ?? undefined,
            header: "CPU",
            sortUndefined: "last",
        },
        {
            id: "memory",
            accessorFn: (row) => row.memory ?? undefined,
            header: "Memory",
            sortUndefined: "last",
        },
        {
            id: "networkIn",
            accessorFn: (row) => row.networkIn ?? undefined,
            header: "Net in",
            sortUndefined: "last",
        },
        {
            id: "networkOut",
            accessorFn: (row) => row.networkOut ?? undefined,
            header: "Net out",
            sortUndefined: "last",
        },
    ]);

    const columnIcons = new Map<string, typeof Cube>([
        ["name", Cube],
        ["status", Pulse],
        ["clusterName", Stack],
        ["machines", HardDrives],
        ["cpu", Cpu],
        ["memory", Memory],
        ["networkIn", ArrowDown],
        ["networkOut", ArrowUp],
    ]);

    const showCluster = $derived(
        new Set(data.map((row) => row.clusterId)).size > 1,
    );

    const table = $derived.by(() => {
        const instance = createTable<ServiceRow>({
            data: rows,
            columns,
            state: {},
            onStateChange: () => {},
            renderFallbackValue: "—",
            onSortingChange: (update) => {
                void sortParam.set(functionalUpdate(update, sorting));
                scrollToFirstRow();
            },
            getCoreRowModel: getCoreRowModel(),
            getSortedRowModel: getSortedRowModel(),
            getFilteredRowModel: getFilteredRowModel(),
            getRowId: (row) => row.key,
            // A grouped service also matches by its containers' names, like the charts.
            globalFilterFn: (row, columnId, value: string, addMeta) =>
                filterFns.includesString(
                    row,
                    columnId,
                    value,
                    addMeta,
                ) ||
                (columnId === "name" &&
                    row.original.containers.some((container) =>
                        containerLabel(container)
                            .toLowerCase()
                            .includes(value.toLowerCase()),
                    )),
        });

        const state = {
            ...instance.initialState,
            sorting,
            globalFilter: search,
            columnVisibility: {
                clusterName: showCluster,
                machines: !oneMachine,
            },
        };

        instance.setOptions((options) => ({ ...options, state }));

        return instance;
    });

    // Problems come first until someone picks their own sort.
    const services = $derived.by(() => {
        const rows = table.getRowModel().rows;

        if (sortParam.current !== null) return rows;

        return rows.toSorted(
            (a, b) =>
                levelRank[healthOf(a.original).level] -
                levelRank[healthOf(b.original).level],
        );
    });

    const needAttention = $derived(
        services.filter(
            ({ original }) => healthOf(original).level !== "ok",
        ).length,
    );

    const expanded = (key: string) => expandAll !== toggled.has(key);

    type Line = {
        key: string;
        service: ServiceRow;
        container?: ContainerRow;
    };

    const lines = $derived(
        services.flatMap(({ original: service }): Line[] => [
            { key: service.key, service },
            ...(expanded(service.key)
                ? service.containers.map((container) => ({
                      key: container.key,
                      service,
                      container,
                  }))
                : []),
        ]),
    );

    // Share flexible tracks across the header and rows, preserving readable minimums.
    const tableGrid = $derived(
        oneMachine
            ? "grid-cols-[minmax(13rem,3fr)_minmax(6.5rem,0.8fr)_minmax(9rem,1fr)_minmax(10.5rem,1fr)_minmax(7rem,1fr)_minmax(7rem,1fr)]"
            : showCluster
              ? "grid-cols-[minmax(12rem,3fr)_minmax(6.5rem,0.8fr)_minmax(6rem,1fr)_minmax(6rem,1fr)_minmax(9rem,1fr)_minmax(10.5rem,1fr)_minmax(7rem,1fr)_minmax(7rem,1fr)]"
              : "grid-cols-[minmax(13rem,3fr)_minmax(6.5rem,0.8fr)_minmax(6rem,1fr)_minmax(9rem,1fr)_minmax(10.5rem,1fr)_minmax(7rem,1fr)_minmax(7rem,1fr)]",
    );

    // The sum of the tracks' minimums.
    const tableWidth = $derived(
        oneMachine
            ? "min-w-[53rem]"
            : showCluster
              ? "min-w-[64rem]"
              : "min-w-[59rem]",
    );

    // When the page scrolls and the table fits, it is no scroll container of its own, so its
    // header sticks to the page.
    const pageScroll = $derived(
        oneMachine
            ? "xl:[@media(height<56rem)]:@min-[53rem]:max-h-none xl:[@media(height<56rem)]:@min-[53rem]:overflow-visible"
            : showCluster
              ? "xl:[@media(height<56rem)]:@min-[64rem]:max-h-none xl:[@media(height<56rem)]:@min-[64rem]:overflow-visible"
              : "xl:[@media(height<56rem)]:@min-[59rem]:max-h-none xl:[@media(height<56rem)]:@min-[59rem]:overflow-visible",
    );

    const missingMetrics = $derived(
        !loading &&
            data.length > 0 &&
            data.every(
                (row) => row.cpu === null && row.memory === null,
            ),
    );

    function toggle(key: string) {
        if (toggled.has(key)) toggled.delete(key);
        else toggled.add(key);
    }

    let hoverTimer: ReturnType<typeof setTimeout> | undefined;

    // Highlighting redraws every chart, so wait until the pointer rests instead of
    // redrawing for each row that scrolls past it.
    function hover(key: string) {
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => {
            // The charts draw services, so a container highlights the one it belongs to.
            hovered =
                data.find(
                    (service) =>
                        service.key === key ||
                        service.containers.some(
                            (container) => container.key === key,
                        ),
                )?.key ?? "";
        }, 100);
    }

    onDestroy(() => clearTimeout(hoverTimer));

    const reasonColors = {
        ok: "text-muted-foreground",
        warning: "text-warning-foreground",
        error: "text-destructive-foreground",
    };

    const statusLabels = {
        ok: "Running",
        warning: "Degraded",
        error: "Unhealthy",
    };

    const statusVariants = {
        ok: "success",
        warning: "warning",
        error: "error",
    } as const;

    const meterColors = {
        normal: "bg-primary",
        warning: "bg-warning",
        critical: "bg-destructive",
    };

    function cpuTitle(row: ServiceRow | ContainerRow) {
        if (row.cpu === null) return undefined;

        const limit = row.cpuLimit
            ? ` of ${cores(row.cpuLimit)} limit`
            : "";

        return `${cores(row.cpu / 100)}${limit} · ${percent(row.cpuPercent)}`;
    }

    function memoryTitle(row: ServiceRow | ContainerRow) {
        if (row.memory === null) return undefined;

        const limit = row.memoryLimit
            ? `of ${bytes(row.memoryLimit)} limit`
            : "of machine memory";

        return `${percent(row.memoryPercent)} ${limit}`;
    }
</script>

{#snippet entityIcon(src: string | null)}
    {#if src}
        <img
            {src}
            alt=""
            aria-hidden="true"
            class="size-4.5 shrink-0 object-contain"
        />
    {:else}
        <Cube
            class="size-4.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
        />
    {/if}
{/snippet}

{#snippet status(health: Health)}
    <Badge
        variant={statusVariants[health.level]}
        title={health.reason}
    >
        {#if health.level === "ok"}
            <CheckCircle aria-hidden="true" />
        {:else}
            <WarningCircle aria-hidden="true" />
        {/if}
        {statusLabels[health.level]}
    </Badge>
{/snippet}

{#snippet meter(
    label: string,
    kind: "cpu" | "memory",
    value: number | null,
)}
    <!-- Keeps its width without a value, so the numbers stay aligned. -->
    <div class="w-12 shrink-0">
        {#if value !== null}
            <Meter value={Math.min(value, 100)} aria-label={label}>
                <MeterTrack class="h-1.5 rounded-full">
                    <MeterIndicator
                        class={meterColors[usageLevel(kind, value)]}
                    />
                </MeterTrack>
            </Meter>
        {/if}
    </div>
{/snippet}

{#snippet rate(value: number | null)}
    <TableCell
        class="flex items-center justify-end px-3.5 py-0 tabular-nums {value
            ? ''
            : 'text-muted-foreground'}"
    >
        {bandwidth(value)}
    </TableCell>
{/snippet}

{#snippet usage(row: ServiceRow | ContainerRow)}
    <TableCell
        class="flex items-center justify-end gap-3 px-3.5 py-0 tabular-nums"
        title={cpuTitle(row)}
    >
        {@render meter("CPU share", "cpu", row.cpuPercent)}
        <span class="w-14 text-right">{percent(row.cpu)}</span>
    </TableCell>
    <TableCell
        class="flex items-center justify-end gap-3 px-3.5 py-0 tabular-nums"
        title={memoryTitle(row)}
    >
        {@render meter("Memory share", "memory", row.memoryPercent)}
        <span class="w-20 text-right">{bytes(row.memory)}</span>
    </TableCell>
    {@render rate(row.networkIn)}
    {@render rate(row.networkOut)}
{/snippet}

{#snippet tableHeader()}
    <TableHeader class="sticky top-0 z-10 grid bg-card">
        <TableRow class="grid h-10 {tableGrid}">
            {#each table.getHeaderGroups()[0]?.headers ?? [] as header (header.id)}
                {@const sorted = header.column.getIsSorted()}
                {@const numeric = numericColumns.includes(header.id)}
                {@const Icon = columnIcons.get(header.id)}
                <TableHead
                    class="flex h-full min-w-0 items-center px-3.5 {numeric
                        ? 'justify-end'
                        : ''}"
                    title={columnHints.get(header.id)}
                    aria-sort={sorted === "desc"
                        ? "descending"
                        : sorted === "asc"
                          ? "ascending"
                          : "none"}
                >
                    <Button
                        variant="ghost"
                        size="sm"
                        class="h-8 px-2 text-sm font-medium text-muted-foreground hover:text-foreground {numeric
                            ? '-mr-2 flex-row-reverse'
                            : '-ml-2'}"
                        onclick={header.column.getToggleSortingHandler()}
                    >
                        {#if Icon}
                            <Icon
                                class="size-3.5 opacity-70"
                                aria-hidden="true"
                            />
                        {/if}
                        {header.column.columnDef.header}
                        {#if sorted === "desc"}
                            <ArrowDown
                                class="size-3"
                                aria-hidden="true"
                            />
                        {:else if sorted === "asc"}
                            <ArrowUp
                                class="size-3"
                                aria-hidden="true"
                            />
                        {/if}
                    </Button>
                </TableHead>
            {/each}
        </TableRow>
    </TableHeader>
{/snippet}

{#snippet placeholderRow()}
    <TableRow class="grid h-14 {tableGrid}">
        <TableCell
            class="flex min-w-0 items-center gap-2.5 px-3.5 py-0"
        >
            {#if !containers}
                <Button
                    variant="ghost"
                    size="icon-sm"
                    class="-ml-2 shrink-0"
                    tabindex={-1}
                    aria-hidden="true"
                >
                    <ChevronRight class="size-4" />
                </Button>
            {/if}
            {@render entityIcon(null)}
            <div class="min-w-0">
                <div class="truncate font-medium leading-5">
                    Service name
                </div>
                <div class="mt-0.5 truncate text-xs leading-4">
                    2/2 running
                </div>
            </div>
        </TableCell>
        <TableCell class="flex items-center px-3.5 py-0">
            <Badge variant="success">
                <CheckCircle aria-hidden="true" />
                Running
            </Badge>
        </TableCell>
        {#if showCluster}
            <TableCell
                class="flex min-w-0 items-center px-3.5 py-0 text-muted-foreground"
            >
                <span class="truncate leading-5">cluster</span>
            </TableCell>
        {/if}
        {#if !oneMachine}
            <TableCell
                class="flex min-w-0 items-center px-3.5 py-0 text-muted-foreground"
            >
                <span class="truncate leading-5">machine</span>
            </TableCell>
        {/if}
        <TableCell
            class="flex items-center justify-end gap-3 px-3.5 py-0 tabular-nums"
        >
            <span
                class="block h-1.5 w-12 shrink-0 rounded-full bg-muted"
            ></span>
            <span class="w-14 text-right">0.0%</span>
        </TableCell>
        <TableCell
            class="flex items-center justify-end gap-3 px-3.5 py-0 tabular-nums"
        >
            <span
                class="block h-1.5 w-12 shrink-0 rounded-full bg-muted"
            ></span>
            <span class="w-20 text-right">0 MiB</span>
        </TableCell>
        <TableCell class="flex items-center justify-end px-3.5 py-0">
            <span class="w-14 text-right">0 B/s</span>
        </TableCell>
        <TableCell class="flex items-center justify-end px-3.5 py-0">
            <span class="w-14 text-right">0 B/s</span>
        </TableCell>
    </TableRow>
{/snippet}

<TooltipProvider delay={100}>
    <!-- Scrolls inside only when the window is tall enough to fit it below the charts; otherwise the page does. -->
    <Frame
        class="xl:shrink-0 xl:[@media(min-height:56rem)]:min-h-0 xl:[@media(min-height:56rem)]:flex-[1_0_28rem]"
    >
        <FrameHeader
            class="flex-row flex-wrap items-center justify-between gap-3"
        >
            <div class="flex items-center gap-3">
                <FrameTitle>
                    {title}
                </FrameTitle>
                {#if loading}
                    <span
                        class="flex items-center gap-3"
                        aria-hidden="true"
                    >
                        <span
                            class="block h-2 w-16 rounded-full bg-foreground/10"
                        ></span>
                        <span
                            class="block h-2 w-20 rounded-full bg-foreground/5"
                        ></span>
                    </span>
                {:else}
                    <span class="text-xs text-muted-foreground">
                        {services.length}
                        {services.length === 1 ? noun : `${noun}s`}
                    </span>
                    {#if needAttention}<span
                            class="text-xs text-warning-foreground"
                        >
                            {needAttention}
                            {needAttention === 1 ? "needs" : "need"} attention
                        </span>{/if}
                {/if}
            </div>
            <div
                class={[
                    "flex w-full items-center gap-3",
                    expandAll ? "max-w-64" : "sm:w-auto",
                ]}
            >
                {#if !expandAll}
                    <label
                        class="flex shrink-0 cursor-pointer items-center gap-2 text-sm"
                    >
                        Grouped
                        <Switch
                            bind:checked={
                                () => grouped.current,
                                (value) => (grouped.current = value)
                            }
                        />
                    </label>
                {/if}
                <Input
                    aria-label={`Filter ${noun}s`}
                    placeholder={`Filter ${noun}s…`}
                    value={search}
                    oninput={(event) => {
                        search = event.currentTarget.value;
                        scrollToFirstRow();
                    }}
                    class={expandAll
                        ? "max-w-64"
                        : "min-w-0 flex-1 sm:w-64 sm:flex-none"}
                />
            </div>
        </FrameHeader>
        <FramePanel
            class="@container overflow-clip bg-card p-0 xl:flex xl:flex-col xl:[@media(min-height:56rem)]:min-h-0 xl:[@media(min-height:56rem)]:flex-1"
        >
            {#if missingMetrics}<p
                    class="border-b px-4 py-3 text-sm text-muted-foreground"
                >
                    No per-{noun} samples are available. Check the cluster's
                    cAdvisor collector and service-label collection. Host
                    charts remain available.
                </p>{/if}
            {#if loading}
                <Skeleton
                    loading
                    label={`Loading ${noun}s`}
                    class={tableWidth}
                >
                    <table class="grid w-full text-sm">
                        {@render tableHeader()}
                        <TableBody class="relative block">
                            {#each { length: 8 }, index (index)}
                                {@render placeholderRow()}
                            {/each}
                        </TableBody>
                    </table>
                </Skeleton>
            {:else}
                <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to scroll the viewport.) -->
                <div
                    bind:this={viewport}
                    class="{pageScroll} max-h-[60vh] overflow-auto xl:[@media(min-height:56rem)]:max-h-none xl:[@media(min-height:56rem)]:min-h-0 xl:[@media(min-height:56rem)]:flex-1"
                    tabindex="0"
                    role="region"
                    aria-label={`${title} usage table`}
                >
                    <table class="grid w-full {tableWidth} text-sm">
                        <caption class="sr-only">
                            Current usage per {noun}, problems first{containers
                                ? ""
                                : ", expandable to its containers"}.
                            CPU 100% equals one core.
                        </caption>
                        {@render tableHeader()}
                        <TableBody class="block">
                            {#each lines as line (line.key)}
                                {#if line.container}
                                    {@const container =
                                        line.container}
                                    {@const health = containerHealth(
                                        container,
                                        Date.now(),
                                    )}
                                    <TableRow
                                        aria-level={2}
                                        class="grid h-14 {tableGrid} bg-muted/30"
                                    >
                                        <TableCell
                                            class="flex min-w-0 items-center gap-2.5 px-3.5 py-0"
                                        >
                                            <!-- Lines the tile up with the service's, past its caret. -->
                                            <span
                                                class="-ml-2 size-8 shrink-0 sm:size-7"
                                            ></span>
                                            {@render entityIcon(
                                                line.service.icon ??
                                                    imageIcon(
                                                        container.image,
                                                    ),
                                            )}
                                            <div class="min-w-0">
                                                <div
                                                    class="truncate font-mono text-xs leading-4"
                                                    title={container.name}
                                                >
                                                    {containerLabel(
                                                        container,
                                                    )}
                                                </div>
                                                <div
                                                    class="mt-0.5 truncate text-xs leading-4 {reasonColors[
                                                        health.level
                                                    ]}"
                                                    title={container.startedAt
                                                        ? `Started ${new Date(container.startedAt).toLocaleString()}`
                                                        : undefined}
                                                >
                                                    {health.reason}
                                                </div>
                                            </div>
                                        </TableCell>
                                        <TableCell
                                            class="flex items-center px-3.5 py-0"
                                        >
                                            {@render status(health)}
                                        </TableCell>
                                        {#if showCluster}<TableCell
                                                class="px-3.5 py-0"
                                            ></TableCell>{/if}
                                        {#if !oneMachine}
                                            <TableCell
                                                class="flex min-w-0 items-center px-3.5 py-0 text-muted-foreground"
                                                title={container.machineName}
                                            >
                                                <span
                                                    class="truncate leading-5"
                                                >
                                                    {container.machineName}
                                                </span>
                                            </TableCell>
                                        {/if}
                                        {@render usage(container)}
                                    </TableRow>
                                {:else}
                                    {@const row = line.service}
                                    {@const health = healthOf(row)}
                                    <TableRow
                                        aria-level={1}
                                        class="grid h-14 {tableGrid} {row
                                            .containers.length &&
                                        !containers
                                            ? 'cursor-pointer'
                                            : ''}"
                                        onpointerenter={() =>
                                            hover(row.key)}
                                        onpointerleave={() =>
                                            hover("")}
                                        onclick={() => {
                                            if (
                                                !containers &&
                                                row.containers.length
                                            )
                                                toggle(row.key);
                                        }}
                                    >
                                        <TableCell
                                            class="flex min-w-0 items-center gap-2.5 px-3.5 py-0"
                                        >
                                            {#if !containers}
                                                <Button
                                                    variant="ghost"
                                                    size="icon-sm"
                                                    class="-ml-2 shrink-0"
                                                    aria-label={`${expanded(row.key) ? "Hide" : "Show"} containers of ${row.name}`}
                                                    aria-expanded={expanded(
                                                        row.key,
                                                    )}
                                                    disabled={!row
                                                        .containers
                                                        .length}
                                                    onclick={(
                                                        event: MouseEvent,
                                                    ) => {
                                                        event.stopPropagation();
                                                        toggle(
                                                            row.key,
                                                        );
                                                    }}
                                                >
                                                    <ChevronRight
                                                        class="size-4 transition-transform {expanded(
                                                            row.key,
                                                        )
                                                            ? 'rotate-90'
                                                            : ''}"
                                                    />
                                                </Button>
                                            {/if}
                                            {@render entityIcon(
                                                row.icon ??
                                                    imageIcon(
                                                        row
                                                            .containers[0]
                                                            ?.image,
                                                    ),
                                            )}
                                            <div class="min-w-0">
                                                {#if row.resource}
                                                    <Tooltip>
                                                        <TooltipTrigger
                                                            as="a"
                                                            {...{
                                                                href: resourceHref(
                                                                    row
                                                                        .resource
                                                                        .projectId,
                                                                    row
                                                                        .resource
                                                                        .resourceId,
                                                                ),
                                                            }}
                                                            class="block truncate font-medium leading-5 underline-offset-4 hover:underline focus-visible:underline"
                                                            onclick={(
                                                                event: MouseEvent,
                                                            ) =>
                                                                event.stopPropagation()}
                                                        >
                                                            {row.name}
                                                        </TooltipTrigger>
                                                        <TooltipPopup
                                                            side="top"
                                                            sideOffset={6}
                                                        >
                                                            Open {row
                                                                .resource
                                                                .name} on
                                                            the canvas
                                                        </TooltipPopup>
                                                    </Tooltip>
                                                {:else}
                                                    <span
                                                        class="block truncate font-medium leading-5"
                                                        title={row.name}
                                                    >
                                                        {row.name}
                                                    </span>
                                                {/if}
                                                <div
                                                    class="mt-0.5 truncate text-xs leading-4 {reasonColors[
                                                        health.level
                                                    ]}"
                                                    title={health.reason}
                                                >
                                                    {health.reason}
                                                </div>
                                            </div>
                                        </TableCell>
                                        <TableCell
                                            class="flex items-center px-3.5 py-0"
                                        >
                                            {@render status(health)}
                                        </TableCell>
                                        {#if showCluster}<TableCell
                                                class="flex min-w-0 items-center px-3.5 py-0 text-muted-foreground"
                                                title={row.clusterName}
                                            >
                                                <span
                                                    class="truncate leading-5"
                                                >
                                                    {row.clusterName}
                                                </span>
                                            </TableCell>{/if}
                                        {#if !oneMachine}
                                            <TableCell
                                                class="flex min-w-0 items-center px-3.5 py-0 text-muted-foreground"
                                                title={row.machines.join(
                                                    ", ",
                                                )}
                                            >
                                                <span
                                                    class="truncate leading-5"
                                                >
                                                    {row.machines
                                                        .length > 1
                                                        ? `${row.machines.length} machines`
                                                        : (row
                                                              .machines[0] ??
                                                          "Unscheduled")}
                                                </span>
                                            </TableCell>
                                        {/if}
                                        {@render usage(row)}
                                    </TableRow>
                                {/if}
                            {:else}<TableRow
                                    class="grid h-32 {tableGrid}"
                                >
                                    <TableCell
                                        colspan={columns.length}
                                        class="col-span-full flex items-center justify-center text-center text-muted-foreground"
                                    >
                                        {search
                                            ? `No ${noun}s match your search.`
                                            : oneMachine
                                              ? "No containers on this machine."
                                              : `No ${noun}s for the selected clusters and machines.`}
                                    </TableCell>
                                </TableRow>{/each}
                        </TableBody>
                    </table>
                </div>
            {/if}
        </FramePanel>
    </Frame>
</TooltipProvider>
