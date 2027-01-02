<!-- A cluster's volumes and databases on a clock of their backups, problems first. -->
<script lang="ts">
    import { resourceHref } from "$lib/api/hrefs";
    import HardDrive from "$lib/lunicons/HardDriveIcon.svelte";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import { Spinner } from "$lib/components/ui/spinner";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import {
        ago,
        formatDurationMs,
        formatImageSize,
        logDateTime,
    } from "$lib/format";
    import { cn } from "$lib/utils";
    import {
        parseAsArrayOf,
        parseAsString,
        useQueryStates,
    } from "nuqs-svelte";
    import CaretRight from "$lib/lunicons/ChevronRightIcon.svelte";
    import Database from "$lib/lunicons/DatabaseIcon.svelte";
    import type { Snippet } from "svelte";
    import {
        type Block,
        type ClusterVolume,
        clockBlocks,
        clockPosition,
        clockTicks,
        groupAbove,
        upcoming,
        volumeKey,
        volumePlace,
        volumeTitle,
    } from "./backup-clock";
    import BackupLane from "./backup-lane.svelte";
    import { scheduleLabel } from "./backup-settings";

    let {
        volumes,
        now,
        onsetup,
        onrestore,
        onopen,
        children,
    }: {
        volumes: ClusterVolume[];
        now: number;
        onsetup: (key: string) => void;
        onrestore: (
            volume: ClusterVolume,
            run: ClusterVolume["runs"][number],
        ) => void;
        /** Opens a volume no resource has, or the log of one of its backups. */
        onopen: (volume: string, runId?: string) => void;
        /** More rows, under the volumes. */
        children?: Snippet;
    } = $props();

    const view = useQueryStates(
        {
            // The projects whose volumes are listed, and the hour whose backups are.
            open: parseAsArrayOf(parseAsString).withDefault([]),
            slot: parseAsString,
        },
        { shallow: true, scroll: false },
    );

    // Problems first, then what isn't backed up, then what is at work.
    const rank = ({ backup, unsupported, running }: ClusterVolume) =>
        backup?.problem
            ? 0
            : !backup && !unsupported
              ? 1
              : running
                ? 2
                : 3;

    const rows = $derived(
        volumes
            .map((volume) => {
                const times = upcoming(volume.backup, now);

                return {
                    ...volume,
                    key: volumeKey(volume),
                    title: volumeTitle(volume),
                    rank: rank(volume),
                    upcoming: times,
                    blocks: clockBlocks(
                        [{ runs: volume.runs, upcoming: times }],
                        now,
                    ),
                };
            })
            .sort((a, b) => a.rank - b.rank),
    );

    type Row = (typeof rows)[number];

    const grouped = $derived(rows.length > groupAbove);

    // In the order their most pressing volume comes.
    const projects = $derived(
        [
            ...Map.groupBy(
                rows,
                ({ projectId }) => projectId ?? "external",
            ),
        ].map(([id, items]) => ({
            id,
            name: volumePlace(items[0]!),
            items,
            blocks: clockBlocks(items, now),
        })),
    );

    const load = $derived(grouped ? clockBlocks(rows, now) : []);

    const most = $derived(
        Math.max(...load.map((block) => block.volumes)),
    );

    const labels = $derived(
        clockTicks(now).filter(
            (tick) =>
                tick.getHours() % 12 === 0 &&
                // Clear of "Now" and of both ends.
                Math.abs(clockPosition(tick.getTime(), now) - 50) >
                    9 &&
                Math.abs(clockPosition(tick.getTime(), now) - 50) <
                    47,
        ),
    );

    const pick = (row: Row, key: string) => {
        const slot = `${row.key}/${key}`;

        void view.set({
            slot: view.slot.current === slot ? null : slot,
        });
    };

    const toggle = (id: string) =>
        void view.set({
            open: view.open.current.includes(id)
                ? view.open.current.filter((open) => open !== id)
                : [...view.open.current, id],
        });

    // A database has its backups in its own panel, other volumes in theirs.
    const node = (row: Row & { resourceId: string }) =>
        row.type === "database" && row.kind !== "volume"
            ? row.resourceId
            : encodeURIComponent(row.key);

    const logHref = (
        row: Row & { resourceId: string },
        runId: string,
    ) =>
        `${resourceHref(row.projectId, node(row), row.environmentId)}&tab=backups&backup=${runId}`;

    const latestFirst = (runs: Row["runs"]) =>
        runs.toSorted(
            (a, b) => b.startedAt.getTime() - a.startedAt.getTime(),
        );

    const lane =
        "relative w-full min-w-88 in-data-[variant=card]:p-0";
</script>

{#snippet status(row: Row)}
    {#if row.unsupported}
        <Badge variant="secondary">Not supported yet</Badge>
    {:else if !row.backup}
        <Badge variant="secondary">Not backed up</Badge>
    {:else if row.running}
        <Badge variant="info">
            <Spinner class="size-3" />
            Backing up
        </Badge>
    {:else if row.backup.problem}
        <Badge variant="error">Failing</Badge>
    {:else if row.lastBackupAt}
        <Badge variant="success">Backed up</Badge>
    {:else}
        <Badge variant="info">Starting</Badge>
    {/if}
{/snippet}

{#snippet projectStatus(items: Row[])}
    {@const failing = items.filter(({ rank }) => rank === 0).length}
    {@const missing = items.filter(({ rank }) => rank === 1).length}
    {@const running = items.filter((item) => item.running).length}
    {#if failing}
        <Badge variant="error">{failing} failing</Badge>
    {:else if missing}
        <Badge variant="secondary">{missing} not backed up</Badge>
    {:else if running}
        <Badge variant="info">
            <Spinner class="size-3" />
            {running} backing up
        </Badge>
    {:else if items.every((item) => item.unsupported)}
        <Badge variant="secondary">Not supported yet</Badge>
    {:else if items.some((item) => item.backup && !item.lastBackupAt)}
        <Badge variant="info">Starting</Badge>
    {:else}
        <Badge variant="success">Backed up</Badge>
    {/if}
{/snippet}

{#snippet details(row: Row, block: Block<Row["runs"][number]>)}
    <ul class="divide-y rounded-lg bg-muted">
        {#each latestFirst(block.runs) as run (run.id)}
            <li
                class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2"
            >
                <span class="font-medium">
                    {logDateTime(run.startedAt.getTime())}
                </span>
                <span
                    class={cn(
                        "min-w-40 flex-1 leading-5 break-words whitespace-pre-line text-muted-foreground",
                        run.status === "failed" &&
                            "text-destructive-foreground",
                    )}
                >
                    {#if run.status === "running"}
                        Backing up
                    {:else if run.status === "stopped"}
                        Stopped before it finished
                    {:else if run.status === "failed"}
                        {run.error ?? "Failed"}
                    {:else if run.expired}
                        No longer kept
                    {:else if run.finishedAt}
                        {formatImageSize(run.addedBytes)} added in {formatDurationMs(
                            run.finishedAt.getTime() -
                                run.startedAt.getTime(),
                        )}
                    {/if}
                    {#if run.count > 1}
                        (last of {run.count} that hour)
                    {/if}
                </span>
                <Button
                    size="xs"
                    variant="outline"
                    {...row.resourceId
                        ? { href: logHref(row, run.id) }
                        : {
                              onclick: () =>
                                  onopen(row.volume, run.id),
                          }}
                >
                    Logs
                </Button>
                {#if run.status === "completed" && !run.expired}
                    <Button
                        size="xs"
                        variant="outline"
                        onclick={() => onrestore(row, run)}
                    >
                        Restore
                    </Button>
                {/if}
            </li>
        {/each}
    </ul>
{/snippet}

{#snippet volumeRow(row: Row, nested: boolean)}
    {@const picked = row.blocks.find(
        ({ key }) => view.slot.current === `${row.key}/${key}`,
    )}
    {@const facts = [
        nested ? null : volumePlace(row),
        row.backup && scheduleLabel(row.backup),
        row.backup?.bucket,
    ]
        .filter(Boolean)
        .join(" · ")}
    {@const more = row.backup?.problem || picked}
    <TableRow class={more ? "border-b-0" : undefined}>
        <TableCell class={nested ? "ps-10!" : undefined}>
            <span class="flex items-center gap-2.5">
                {#if row.kind !== "volume" || row.unsupported}
                    <Database
                        class="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                    />
                {:else}
                    <HardDrive
                        class="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                    />
                {/if}
                <span class="w-36 min-w-0 sm:w-52">
                    {#if row.resourceId}
                        <a
                            class="block truncate leading-5 font-medium hover:underline"
                            href={resourceHref(
                                row.projectId,
                                row.resourceId,
                                row.environmentId,
                            )}
                            title={row.title}
                        >
                            {row.title}
                        </a>
                    {:else}
                        <button
                            type="button"
                            class="block max-w-full truncate rounded-sm leading-5 font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                            title={row.title}
                            onclick={() => onopen(row.volume)}
                        >
                            {row.title}
                        </button>
                    {/if}
                    {#if facts}
                        <span
                            class="block truncate text-xs leading-4 text-muted-foreground"
                            title={facts}
                        >
                            {facts}
                        </span>
                    {/if}
                </span>
            </span>
        </TableCell>
        <TableCell class={lane}>
            <BackupLane
                name={row.title}
                blocks={row.blocks}
                {now}
                log={row.backup?.pitr &&
                row.backup.pitrFrom &&
                row.backup.pitrTo
                    ? {
                          from: row.backup.pitrFrom,
                          to: row.backup.pitrTo,
                      }
                    : null}
                selected={picked?.key}
                onselect={(key) => pick(row, key)}
            />
            {#if !row.backup && !row.unsupported}
                <Button
                    size="xs"
                    variant="outline"
                    class="relative ms-2 bg-card dark:bg-card"
                    aria-label="Set up backups of {row.title}"
                    onclick={() => onsetup(row.key)}
                >
                    Set up
                </Button>
            {/if}
        </TableCell>
        <TableCell>
            {@render status(row)}
            {#if row.lastBackupAt}
                <span
                    class="mt-1 block text-xs text-muted-foreground"
                >
                    {ago(row.lastBackupAt, now)}
                </span>
            {/if}
        </TableCell>
    </TableRow>
    {#if more}
        <TableRow>
            <TableCell
                colspan={3}
                class={cn(
                    "space-y-2 whitespace-normal in-data-[variant=card]:pt-0",
                    nested ? "ps-16.5!" : "ps-10!",
                )}
            >
                {#if row.backup?.problem}
                    <p
                        class="text-xs leading-4 break-words whitespace-pre-line text-destructive-foreground"
                    >
                        {row.backup.problem}
                    </p>
                {/if}
                {#if picked}
                    {@render details(row, picked)}
                {/if}
            </TableCell>
        </TableRow>
    {/if}
{/snippet}

<Table variant="card">
    <TableHeader>
        <TableRow>
            <TableHead
                class="align-bottom in-data-[variant=card]:pb-3"
            >
                {grouped ? "Project" : "Name"}
            </TableHead>
            <TableHead
                class={cn(
                    "relative w-full min-w-88 in-data-[variant=card]:p-0",
                    grouped && "h-20",
                )}
            >
                <div
                    class="absolute inset-y-0 start-0 end-5 text-xs font-normal tabular-nums"
                >
                    {#each load as block (block.key)}
                        {@const label = `${new Date(block.start).toLocaleString(undefined, { weekday: "short", hour: "2-digit" })}: ${block.volumes} ${block.volumes === 1 ? "backup" : "backups"}`}
                        <span
                            role="img"
                            aria-label={label}
                            title={label}
                            class={cn(
                                "absolute bottom-8 w-[calc(100%/48-1px)] rounded-t-xs",
                                block.upcoming
                                    ? "bg-foreground/15"
                                    : "bg-foreground/40",
                            )}
                            style:left="{clockPosition(
                                block.start,
                                now,
                            )}%"
                            style:height="{Math.max(
                                2,
                                (block.volumes / most) * 36,
                            )}px"
                        ></span>
                    {/each}
                    {#each labels as tick (tick.getTime())}
                        <span
                            class="absolute bottom-3 -translate-x-1/2"
                            style:left="{clockPosition(
                                tick.getTime(),
                                now,
                            )}%"
                        >
                            {tick.getHours()
                                ? tick.toLocaleTimeString(undefined, {
                                      hour: "2-digit",
                                      minute: "2-digit",
                                  })
                                : tick.toLocaleDateString(undefined, {
                                      weekday: "short",
                                  })}
                        </span>
                    {/each}
                    <span
                        class="absolute bottom-3 left-1/2 -translate-x-1/2 font-semibold text-foreground"
                    >
                        Now
                    </span>
                </div>
            </TableHead>
            <TableHead
                class="w-36 align-bottom in-data-[variant=card]:pb-3"
            >
                Status
            </TableHead>
        </TableRow>
    </TableHeader>
    <TableBody>
        {#if grouped}
            {#each projects as project (project.id)}
                {@const open = view.open.current.includes(project.id)}
                <TableRow>
                    <TableCell>
                        <button
                            type="button"
                            class="flex w-full items-center gap-2.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            aria-expanded={open}
                            onclick={() => toggle(project.id)}
                        >
                            <CaretRight
                                class={cn(
                                    "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                                    open && "rotate-90",
                                )}
                                aria-hidden="true"
                            />
                            <span class="w-36 min-w-0 sm:w-52">
                                <span
                                    class="block truncate leading-5 font-medium"
                                >
                                    {project.name}
                                </span>
                                <span
                                    class="block text-xs leading-4 text-muted-foreground"
                                >
                                    {project.items.length}
                                    {project.items.length === 1
                                        ? "volume"
                                        : "volumes"}
                                </span>
                            </span>
                        </button>
                    </TableCell>
                    <TableCell class={lane}>
                        <BackupLane
                            name={project.name}
                            blocks={open ? [] : project.blocks}
                            {now}
                        />
                    </TableCell>
                    <TableCell>
                        {@render projectStatus(project.items)}
                    </TableCell>
                </TableRow>
                <!-- What fails is never hidden in a closed one. -->
                {#each project.items.filter(({ rank }) => open || rank === 0) as row (row.key)}
                    {@render volumeRow(row, true)}
                {/each}
            {/each}
        {:else}
            {#each rows as row (row.key)}
                {@render volumeRow(row, false)}
            {/each}
        {/if}
        {@render children?.()}
    </TableBody>
</Table>
