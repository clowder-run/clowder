<!-- The Backups tab of a volume's panel, and of a database's, for the volume its data is in. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import { resourceHref } from "$lib/api/hrefs";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
    } from "$lib/components/ui/empty";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { Spinner } from "$lib/components/ui/spinner";
    import {
        ago,
        elapsed,
        formatDurationMs,
        formatImageSize,
        logDateTime,
    } from "$lib/format";
    import { cn } from "$lib/utils";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import {
        parseAsString,
        useQueryState,
        useQueryStates,
    } from "nuqs-svelte";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Stop from "$lib/lunicons/StopIcon.svelte";
    import { SvelteDate } from "svelte/reactivity";
    import Warning from "$lib/lunicons/AlertTriangleIcon.svelte";
    import BackupDialog from "./backup-dialog.svelte";
    import {
        idleInterval,
        keepLabel,
        scheduleLabel,
    } from "./backup-settings";
    import RecoveryKeyDialog from "./recovery-key-dialog.svelte";
    import RestoreDialog from "./restore-dialog.svelte";

    let {
        target,
        name,
    }: {
        /** Without a volume, it's the one a database keeps its data in. */
        target: Parameters<typeof orpc.backups.get.call>[0];
        name: string;
    } = $props();

    const view = useQueryStates(
        { dialog: parseAsString, run: parseAsString },
        { shallow: true, scroll: false },
    );

    // The backup whose logs are stacked on top of the panel.
    const logs = useQueryState(
        "backup",
        parseAsString.withOptions({
            shallow: true,
            scroll: false,
            history: "push",
        }),
    );

    let allRuns = $state(false);

    // Ticks while something runs.
    const now = new SvelteDate();

    $effect(() => {
        if (!running) return;

        const timer = setInterval(
            () => now.setTime(Date.now()),
            1000,
        );

        return () => clearInterval(timer);
    });

    const query = createQuery(() => ({
        ...orpc.backups.get.queryOptions({
            input: target,
        }),
        // Follows a backup or restore until it settles. The agents work on their own otherwise.
        refetchInterval: ({ state: { data } }) => {
            const waiting =
                data?.backups[0]?.enabled &&
                !data.backups[0].problem &&
                !data.runs.length;

            return waiting ||
                data?.backups[0]?.requested ||
                data?.runs.some(
                    ({ status }) => status === "running",
                ) ||
                data?.restores.some(
                    ({ status }) => status === "running",
                )
                ? 2_000
                : idleInterval(
                      data?.backups.filter(
                          ({ enabled }) => enabled,
                      ) ?? [],
                  );
        },
    }));

    const volume = $derived(query.data?.volume ?? null);

    const backups = $derived(query.data?.backups ?? []);

    /** The one that runs, or the last one that did. */
    const current = $derived(backups[0]);

    const running = $derived(
        query.data?.runs.some(({ status }) => status === "running") ??
            false,
    );

    // The agent takes a few seconds to pick up a backup, and it shows until then.
    const starting = $derived(
        !!current?.enabled &&
            !running &&
            (current.requested ||
                (!current.problem && !query.data?.runs.length)),
    );

    const keyOf = $derived(
        backups.find(({ id }) => id === view.run.current),
    );

    const restorable = $derived(
        (query.data?.runs ?? []).filter(
            ({ status }) => status === "completed",
        ),
    );

    const pickedRun = $derived(
        restorable.find(({ id }) => id === view.run.current),
    );

    const restoreFrom = $derived(
        pickedRun
            ? backups.find(({ id }) => id === pickedRun.backupId)
            : current,
    );

    // A finished restore put a new card on the canvas.
    const finished = $derived(
        query.data?.restores.filter(
            ({ status }) => status === "completed",
        ).length,
    );

    let seen: number | undefined;

    $effect(() => {
        if (seen !== undefined && finished !== seen)
            void queryClient.invalidateQueries({
                queryKey: orpc.resources.key(),
            });

        seen = finished;
    });

    const refresh = () =>
        queryClient.invalidateQueries({
            queryKey: orpc.backups.key(),
        });

    function close() {
        void view.set({ dialog: null, run: null });
    }

    const runState = createMutation(() =>
        orpc.backups.run.mutationOptions({
            onSuccess: refresh,
        }),
    );

    const stopState = createMutation(() =>
        orpc.backups.stop.mutationOptions({ onSettled: refresh }),
    );

    const offState = createMutation(() =>
        orpc.backups.turnOff.mutationOptions({
            onSuccess: async () => {
                close();
                await refresh();
            },
        }),
    );

    const removeState = createMutation(() =>
        orpc.backups.remove.mutationOptions({
            onSuccess: async () => {
                close();
                await refresh();
            },
        }),
    );

    const facts = $derived(
        current
            ? [
                  ["Runs", scheduleLabel(current)],
                  ...(current.nextAt &&
                  current.nextAt.getTime() > Date.now()
                      ? [
                            [
                                "Next",
                                logDateTime(current.nextAt.getTime()),
                            ],
                        ]
                      : []),
                  ["Keeps", keepLabel(current)],
                  ["Bucket", current.bucket],
                  ...(current.kind === "postgres"
                      ? [
                            [
                                "Point-in-time recovery",
                                !current.pitr
                                    ? "Off"
                                    : current.pitrTo
                                      ? `Up to ${ago(current.pitrTo, Date.now())}`
                                      : current.problem
                                        ? "Not running"
                                        : "Starting",
                            ],
                        ]
                      : []),
                  ["Stored", formatImageSize(current.storedBytes)],
              ]
            : [],
    );

    const kinds = { full: "Full", delta: "Changes", snapshot: null };
</script>

<!-- One per bucket it was ever backed up to: what's in each has a key of its own. -->
{#snippet recoveryKeys()}
    {#each backups as backup (backup.id)}
        <MenuItem
            onclick={() =>
                void view.set({
                    dialog: "recovery-key",
                    run: backup.id,
                })}
        >
            {backups.length === 1
                ? "Recovery key"
                : `Recovery key for ${backup.bucket}`}
        </MenuItem>
    {/each}
{/snippet}

{#if query.isPending}
    <Skeleton loading label="Loading backups">
        <div class="space-y-4">
            <p class="h-8 text-xl">Schedule</p>
            <p class="h-10 text-sm">Every day at 03:00, 30 days</p>
            <p class="h-48 text-sm">Backups</p>
        </div>
    </Skeleton>
{:else if query.error}
    <Alert variant="error">
        <AlertDescription>{query.error.message}</AlertDescription>
    </Alert>
{:else if !volume || (volume.unsupported && !backups.length)}
    <p class="py-12 text-center text-sm text-muted-foreground">
        {volume?.unsupported ??
            ("clusterId" in target
                ? "This volume isn't on the cluster."
                : "Deploy this first, then set up its backups.")}
    </p>
{:else}
    <div class="space-y-10">
        {#each new Set([volume.unsupported, current?.problem, runState.error?.message, stopState.error?.message].filter(Boolean)) as message (message)}
            <Alert variant="error" role="alert">
                <AlertDescription
                    class="whitespace-pre-line break-words"
                >
                    {message}
                </AlertDescription>
            </Alert>
        {/each}

        {#if !current?.enabled}
            <Empty class="rounded-xl border border-dashed py-10">
                <EmptyHeader>
                    <EmptyDescription>
                        {current
                            ? "Backups are off. The ones below stay until you delete them."
                            : `${name} isn't backed up.`}
                    </EmptyDescription>
                </EmptyHeader>
                <div class="flex flex-wrap justify-center gap-2">
                    <Button
                        disabled={volume.unsupported !== null}
                        onclick={() =>
                            void view.set({ dialog: "backup" })}
                    >
                        Set up backups
                    </Button>
                    {#if backups.length}
                        <Menu>
                            <MenuTrigger
                                class={buttonVariants({
                                    variant: "outline",
                                })}
                            >
                                Recovery key
                            </MenuTrigger>
                            <MenuPopup>
                                {@render recoveryKeys()}
                            </MenuPopup>
                        </Menu>
                    {/if}
                    {#if current && !current.expiresAt}
                        <Button
                            variant="destructive-outline"
                            onclick={() => {
                                removeState.reset();
                                void view.set({
                                    dialog: "delete-backups",
                                });
                            }}
                        >
                            Delete backups
                        </Button>
                    {/if}
                </div>
            </Empty>
        {:else}
            <section class="space-y-5">
                <div class="flex flex-wrap items-center gap-2">
                    <h3 class="flex-1 text-xl text-muted-foreground">
                        Schedule
                    </h3>
                    <Menu>
                        <MenuTrigger
                            class={cn(
                                buttonVariants({
                                    variant: "ghost",
                                    size: "icon",
                                }),
                                "text-muted-foreground",
                            )}
                            aria-label="Backup actions"
                        >
                            <Ellipsis
                                class="size-4"
                                aria-hidden="true"
                            />
                        </MenuTrigger>
                        <MenuPopup align="end">
                            {@render recoveryKeys()}
                            <MenuItem
                                variant="destructive"
                                onclick={() => {
                                    offState.reset();
                                    void view.set({
                                        dialog: "turn-off-backups",
                                    });
                                }}
                            >
                                Turn off backups
                            </MenuItem>
                        </MenuPopup>
                    </Menu>
                    <Button
                        variant="outline"
                        onclick={() =>
                            void view.set({ dialog: "backup" })}
                    >
                        Edit
                    </Button>
                    {#if restorable.length || current.pitrTo}
                        <Button
                            variant="outline"
                            onclick={() =>
                                void view.set({
                                    dialog: "restore",
                                    run: null,
                                })}
                        >
                            Restore
                        </Button>
                    {/if}
                    <Button
                        loading={runState.isPending}
                        disabled={running || current.requested}
                        onclick={() =>
                            runState.mutate({ backupId: current.id })}
                    >
                        Back up now
                    </Button>
                </div>
                <dl
                    class="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-x-6 gap-y-4"
                >
                    {#each facts as [label, value] (label)}
                        <div class="min-w-0">
                            <dt class="text-xs text-muted-foreground">
                                {label}
                            </dt>
                            <dd
                                class="mt-0.5 text-sm font-medium break-words"
                                title={value}
                            >
                                {value}
                            </dd>
                        </div>
                    {/each}
                </dl>
            </section>
        {/if}

        {#if query.data.restores.length}
            <section class="space-y-4">
                <h3 class="text-xl text-muted-foreground">
                    Restores
                </h3>
                <ul class="divide-y rounded-xl border bg-background">
                    {#each query.data.restores as restore (restore.id)}
                        <li class="flex items-center gap-3 p-3">
                            <div class="min-w-0 flex-1">
                                <p
                                    class="truncate text-sm font-medium"
                                >
                                    {restore.name}
                                </p>
                                <p
                                    class="text-xs leading-5 break-words whitespace-pre-line text-muted-foreground"
                                >
                                    {restore.error ??
                                        logDateTime(
                                            restore.createdAt.getTime(),
                                        )}
                                </p>
                            </div>
                            {#if restore.status === "running"}
                                <Badge variant="info">
                                    <Spinner class="size-3" />
                                    Restoring
                                </Badge>
                            {:else if restore.status === "failed"}
                                <Badge variant="error">Failed</Badge>
                            {:else}
                                <Badge variant="success">
                                    Restored
                                </Badge>
                                {#if restore.resourceId && "projectId" in target}
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        href={resourceHref(
                                            target.projectId,
                                            restore.resourceId,
                                            current?.environmentId ??
                                                undefined,
                                        )}
                                    >
                                        Open
                                    </Button>
                                {/if}
                            {/if}
                        </li>
                    {/each}
                </ul>
            </section>
        {/if}

        {#if query.data.runs.length || current?.enabled}
            <section class="space-y-4">
                <h3 class="text-xl text-muted-foreground">Backups</h3>
                <ul class="divide-y rounded-xl border bg-background">
                    {#if starting}
                        <li
                            class="flex items-center gap-3 p-3 text-sm font-medium"
                        >
                            <span
                                class="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
                            >
                                <Spinner class="size-4" />
                            </span>
                            Starting backup
                        </li>
                    {/if}
                    {#each allRuns ? query.data.runs : query.data.runs.slice(0, 50) as run (run.id)}
                        <li
                            class="flex flex-wrap items-center gap-3 p-3"
                        >
                            <span
                                class="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
                            >
                                {#if run.status === "running"}
                                    <Spinner class="size-4" />
                                {:else if run.status === "failed"}
                                    <Warning
                                        class="size-4"
                                        aria-hidden="true"
                                    />
                                {:else if run.status === "stopped"}
                                    <Stop
                                        class="size-4"
                                        aria-hidden="true"
                                    />
                                {:else}
                                    <Check
                                        class="size-4"
                                        aria-hidden="true"
                                    />
                                {/if}
                            </span>
                            <div class="min-w-40 flex-1">
                                <p class="text-sm font-medium">
                                    {logDateTime(
                                        run.startedAt.getTime(),
                                    )}
                                </p>
                                <p
                                    class="text-xs leading-5 break-words whitespace-pre-line text-muted-foreground"
                                >
                                    {#if run.status === "running"}
                                        Backing up for {elapsed(
                                            run.startedAt,
                                            now.getTime(),
                                        )}
                                    {:else if run.status === "stopped"}
                                        Stopped before it finished
                                    {:else if run.error}
                                        {run.error}
                                    {:else if run.finishedAt}
                                        {formatImageSize(
                                            run.addedBytes,
                                        )} added in {formatDurationMs(
                                            run.finishedAt.getTime() -
                                                run.startedAt.getTime(),
                                        )}
                                    {/if}
                                </p>
                            </div>
                            {#if run.trigger === "manual"}
                                <Badge variant="secondary">
                                    Manual
                                </Badge>
                            {/if}
                            {#if run.status !== "running" && kinds[run.kind]}
                                <Badge variant="secondary">
                                    {kinds[run.kind]}
                                </Badge>
                            {/if}
                            {#if run.status === "failed"}
                                <Badge variant="error">Failed</Badge>
                            {:else if run.status === "running"}
                                <Badge variant="info">Running</Badge>
                                <Button
                                    size="sm"
                                    variant="destructive-outline"
                                    loading={stopState.isPending}
                                    onclick={() =>
                                        stopState.mutate({
                                            backupId: run.backupId,
                                            runId: run.id,
                                        })}
                                >
                                    Stop
                                </Button>
                            {/if}
                            <Button
                                size="sm"
                                variant="outline"
                                onclick={() => void logs.set(run.id)}
                            >
                                Logs
                            </Button>
                            {#if run.status === "completed"}
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onclick={() =>
                                        void view.set({
                                            dialog: "restore",
                                            run: run.id,
                                        })}
                                >
                                    Restore
                                </Button>
                            {/if}
                        </li>
                    {:else}
                        {#if !starting}
                            <li
                                class="p-3 text-sm text-muted-foreground"
                            >
                                No backups yet
                            </li>
                        {/if}
                    {/each}
                </ul>
                {#if !allRuns && query.data.runs.length > 50}
                    <Button
                        variant="ghost"
                        onclick={() => (allRuns = true)}
                    >
                        Show all {query.data.runs.length}
                    </Button>
                {/if}
            </section>
        {/if}
    </div>

    {#if view.dialog.current === "backup"}
        <BackupDialog
            {name}
            clusterId={query.data.clusterId}
            target={{ ...target, volume: volume.name }}
            postgres={volume.kind === "postgres"}
            buckets={query.data.buckets}
            saved={current && !current.expiresAt ? current : null}
            enabled={current?.enabled ?? false}
            onclose={close}
        />
    {:else if view.dialog.current === "restore" && restoreFrom}
        <RestoreDialog
            {name}
            backup={restoreFrom}
            runs={restorable.filter(
                ({ backupId }) => backupId === restoreFrom.id,
            )}
            runId={pickedRun?.id ?? null}
            onclose={close}
        />
    {:else if view.dialog.current === "recovery-key" && keyOf}
        <RecoveryKeyDialog
            {name}
            backupId={keyOf.id}
            onclose={close}
        />
    {/if}

    <ConfirmDialog
        bind:open={
            () => view.dialog.current === "turn-off-backups",
            (open) => {
                if (!open) close();
            }
        }
        title={`Turn off backups of ${name}?`}
        description="No new backups are made. The ones it has stay in the bucket and can still be restored."
        confirmLabel="Turn off backups"
        pending={offState.isPending}
        error={offState.error?.message ?? ""}
        onconfirm={() => {
            if (current) offState.mutate({ backupId: current.id });
        }}
    />
    <ConfirmDialog
        bind:open={
            () => view.dialog.current === "delete-backups",
            (open) => {
                if (!open) close();
            }
        }
        title={`Delete the backups of ${name}?`}
        description="Every backup of it is deleted from the bucket. This can't be undone."
        confirmLabel="Delete backups"
        pending={removeState.isPending}
        error={removeState.error?.message ?? ""}
        onconfirm={() => {
            if (current) removeState.mutate({ backupId: current.id });
        }}
    />
{/if}
