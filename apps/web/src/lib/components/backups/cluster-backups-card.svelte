<!-- Which of a cluster's volumes and databases are backed up, and the buckets they go to. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import BucketIcon from "$lib/lunicons/BucketIcon.svelte";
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
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import { ago, formatDate, formatImageSize } from "$lib/format";
    import { cn } from "$lib/utils";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import AddBucketDialog from "./add-bucket-dialog.svelte";
    import { type ClusterVolume, volumeKey } from "./backup-clock";
    import BackupDialog from "./backup-dialog.svelte";
    import BackupManyDialog from "./backup-many-dialog.svelte";
    import { idleInterval } from "./backup-settings";
    import ClusterBackupsTable from "./cluster-backups-table.svelte";
    import ExternalVolumeSheet from "./external-volume-sheet.svelte";
    import RecoveryKeyDialog from "./recovery-key-dialog.svelte";
    import RestoreDialog from "./restore-dialog.svelte";

    let {
        clusterId,
        canManage,
    }: { clusterId: string; canManage: boolean } = $props();

    const view = useQueryStates(
        {
            dialog: parseAsString,
            bucket: parseAsString,
            // The volume outside Clowder whose backups are open, and the one whose log is.
            volume: parseAsString,
            backup: parseAsString,
        },
        { shallow: true, scroll: false },
    );

    const query = createQuery(() => ({
        ...orpc.backups.list.queryOptions({ input: { clusterId } }),
        // Follows backups that run or are about to, and buckets being set up.
        refetchInterval: ({ state: { data } }) =>
            data?.volumes.some(
                ({ backup, lastBackupAt, running }) =>
                    running ||
                    backup?.requested ||
                    (backup && !backup.problem && !lastBackupAt),
            ) ||
            data?.buckets.some(
                ({ status }) =>
                    status === "provisioning" ||
                    status === "deleting",
            )
                ? 2_000
                : idleInterval(
                      data?.volumes.flatMap(
                          ({ backup }) => backup ?? [],
                      ) ?? [],
                  ),
    }));

    const buckets = $derived(query.data?.buckets ?? []);

    const volumes = $derived(query.data?.volumes ?? []);

    const former = $derived(query.data?.former ?? []);

    const selected = $derived(
        buckets.find(({ id }) => id === view.bucket.current),
    );

    function close() {
        void view.set({ dialog: null, bucket: null });
    }

    const refresh = () =>
        queryClient.invalidateQueries({
            queryKey: orpc.backups.key(),
        });

    const defaultState = createMutation(() =>
        orpc.backups.setDefaultBucket.mutationOptions({
            onSuccess: refresh,
        }),
    );

    const retryState = createMutation(() =>
        orpc.backups.retryBucket.mutationOptions({
            onSuccess: refresh,
        }),
    );

    const removeState = createMutation(() =>
        orpc.backups.removeBucket.mutationOptions({
            onSuccess: async () => {
                close();
                await refresh();
            },
        }),
    );

    const error = $derived(
        query.error ?? defaultState.error ?? retryState.error,
    );

    const setup = $derived(
        volumes.find(
            (volume) =>
                !volume.unsupported &&
                view.dialog.current === `backup-${volumeKey(volume)}`,
        ),
    );

    // Kept while its dialog is open: a newer backup takes its place in the list.
    let restore = $state.raw<{
        volume: ClusterVolume;
        run: ClusterVolume["runs"][number];
    }>();

    // As its own Backups tab calls it.
    const nameOf = (item: ClusterVolume) =>
        item.type === "database" ? item.resource : item.volume;

    const legend = $derived([
        { label: "Backed up", class: "bg-success" },
        { label: "Failed", class: "bg-destructive" },
        { label: "Running", class: "bg-primary" },
        {
            label: "Coming up",
            class: "border border-muted-foreground/70",
        },
        ...(volumes.some(({ backup }) => backup?.pitr)
            ? [
                  {
                      label: "Can go back to any moment",
                      class: "h-0.75! bg-success/70",
                  },
              ]
            : []),
    ]);
</script>

{#if error}
    <Alert variant="error">
        <AlertDescription>{error.message}</AlertDescription>
    </Alert>
{/if}

{#if volumes.length || former.length}
    <Frame class="min-w-0">
        <FrameHeader
            class="flex-row items-center justify-between gap-3 px-2.5 py-3"
        >
            <FrameTitle>Backups</FrameTitle>
            {#if volumes.length}
                <Button
                    size="sm"
                    onclick={() =>
                        void view.set({ dialog: "backup-many" })}
                >
                    Set up backups
                </Button>
            {/if}
        </FrameHeader>
        <ClusterBackupsTable
            {volumes}
            now={query.dataUpdatedAt}
            onsetup={(key) =>
                void view.set({ dialog: `backup-${key}` })}
            onrestore={(volume, run) => {
                restore = { volume, run };
                void view.set({ dialog: "restore" });
            }}
            onopen={(volume, backup) =>
                void view.set({ volume, backup: backup ?? null })}
        >
            {#each former as item (item.id)}
                <TableRow>
                    <TableCell>
                        {#if item.external}
                            <button
                                type="button"
                                class="block max-w-59 truncate rounded-sm leading-5 font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                                onclick={() =>
                                    void view.set({
                                        volume: item.volume,
                                    })}
                            >
                                {item.volume}
                            </button>
                        {:else}
                            <span
                                class="block max-w-59 truncate leading-5 font-medium"
                            >
                                {item.volume}
                            </span>
                        {/if}
                        <span
                            class="block max-w-59 truncate text-xs leading-4 text-muted-foreground"
                        >
                            {item.bucket} · {item.expiresAt
                                ? `Until ${formatDate(item.expiresAt)}`
                                : "Kept"}
                        </span>
                    </TableCell>
                    <TableCell>
                        <span class="flex items-center gap-2">
                            {#if item.lastRunId}
                                <Button
                                    size="xs"
                                    variant="outline"
                                    onclick={() =>
                                        void view.set({
                                            dialog: `restore-${item.id}`,
                                        })}
                                >
                                    Restore
                                </Button>
                            {/if}
                            <Button
                                size="xs"
                                variant="outline"
                                onclick={() =>
                                    void view.set({
                                        dialog: `recovery-key-${item.id}`,
                                    })}
                            >
                                Recovery key
                            </Button>
                        </span>
                    </TableCell>
                    <TableCell>
                        <Badge variant="secondary">
                            {item.external
                                ? "Turned off"
                                : "Resource deleted"}
                        </Badge>
                        {#if item.lastBackupAt}
                            <span
                                class="mt-1 block text-xs text-muted-foreground"
                            >
                                {ago(
                                    item.lastBackupAt,
                                    query.dataUpdatedAt,
                                )}
                            </span>
                        {/if}
                    </TableCell>
                </TableRow>
                {#if view.dialog.current === `restore-${item.id}` && item.lastRunId && item.lastBackupAt}
                    <RestoreDialog
                        name={item.volume}
                        backup={item}
                        runs={[
                            {
                                id: item.lastRunId,
                                startedAt: item.lastBackupAt,
                            },
                        ]}
                        runId={null}
                        onclose={close}
                    />
                {/if}
                {#if view.dialog.current === `recovery-key-${item.id}`}
                    <RecoveryKeyDialog
                        name={item.volume}
                        backupId={item.id}
                        onclose={close}
                    />
                {/if}
            {/each}
        </ClusterBackupsTable>
        <ul
            class="flex flex-wrap gap-x-4 gap-y-1 px-2.5 pt-2.5 pb-1.5 text-xs text-muted-foreground"
        >
            {#each legend as { label, class: mark } (label)}
                <li class="flex items-center gap-1.5">
                    <span
                        class={["size-2.5 rounded-xs", mark]}
                        aria-hidden="true"
                    ></span>
                    {label}
                </li>
            {/each}
        </ul>
    </Frame>
{/if}

<Frame class="min-w-0">
    <FrameHeader
        class="flex-row items-center justify-between gap-3 px-2.5 py-3"
    >
        <FrameTitle>Backup buckets</FrameTitle>
        {#if canManage}
            <Button
                size="sm"
                variant="outline"
                onclick={() =>
                    void view.set({ dialog: "add-backup-bucket" })}
            >
                <Plus class="size-4" aria-hidden="true" />
                Add bucket
            </Button>
        {/if}
    </FrameHeader>
    {#if query.isPending}
        <FramePanel class="p-0">
            <Skeleton loading label="Loading backup buckets">
                <p class="flex h-11 items-center px-4 text-sm">
                    clowder-backups
                </p>
            </Skeleton>
        </FramePanel>
    {:else if !buckets.length}
        <FramePanel>
            <Empty class="p-4 md:py-4">
                <EmptyHeader>
                    <EmptyDescription>
                        Add a bucket to back up this cluster's volumes
                        and databases.
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        </FramePanel>
    {:else}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <TableHead>
                        <span
                            class="inline-flex items-center gap-1.5"
                        >
                            <BucketIcon
                                class="size-3.5 opacity-70"
                                aria-hidden="true"
                            />
                            Bucket
                        </span>
                    </TableHead>
                    <TableHead>S3 connection</TableHead>
                    <TableHead class="text-end">Used by</TableHead>
                    <TableHead class="text-end">Stored</TableHead>
                    <TableHead class="w-10">
                        <span class="sr-only">Actions</span>
                    </TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each buckets as bucket (bucket.id)}
                    <TableRow>
                        <TableCell class="min-w-40">
                            <span class="flex items-center gap-2.5">
                                <BucketIcon
                                    class="size-4 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                />
                                <span class="truncate font-medium">
                                    {bucket.name}
                                </span>
                                {#if bucket.isDefault}
                                    <Badge variant="secondary">
                                        Default
                                    </Badge>
                                {/if}
                                {#if bucket.status === "failed"}
                                    <Badge
                                        variant="error"
                                        title={bucket.error}
                                    >
                                        Failed
                                    </Badge>
                                {:else if bucket.status !== "ready"}
                                    <Badge variant="info">
                                        {bucket.status === "deleting"
                                            ? "Removing"
                                            : "Setting up"}
                                    </Badge>
                                {/if}
                            </span>
                            {#if bucket.error}
                                <span
                                    class="mt-1 block text-xs text-destructive-foreground"
                                >
                                    {bucket.error}
                                </span>
                            {/if}
                        </TableCell>
                        <TableCell>{bucket.connection}</TableCell>
                        <TableCell class="text-end tabular-nums">
                            {bucket.usedBy}
                        </TableCell>
                        <TableCell class="text-end tabular-nums">
                            {bucket.storedBytes
                                ? formatImageSize(bucket.storedBytes)
                                : "–"}
                        </TableCell>
                        <TableCell class="text-end">
                            {#if canManage}
                                <Menu>
                                    <MenuTrigger
                                        class={cn(
                                            buttonVariants({
                                                variant: "ghost",
                                                size: "icon-sm",
                                            }),
                                            "text-muted-foreground hover:text-foreground",
                                        )}
                                        aria-label={`Actions for ${bucket.name}`}
                                    >
                                        <Ellipsis
                                            class="size-4"
                                            aria-hidden="true"
                                        />
                                    </MenuTrigger>
                                    <MenuPopup align="end">
                                        {#if bucket.status === "failed"}
                                            <MenuItem
                                                onclick={() =>
                                                    retryState.mutate(
                                                        {
                                                            clusterId,
                                                            bucketId:
                                                                bucket.id,
                                                        },
                                                    )}
                                            >
                                                Retry
                                            </MenuItem>
                                        {/if}
                                        {#if !bucket.isDefault}
                                            <MenuItem
                                                onclick={() =>
                                                    defaultState.mutate(
                                                        {
                                                            clusterId,
                                                            bucketId:
                                                                bucket.id,
                                                        },
                                                    )}
                                            >
                                                Make default
                                            </MenuItem>
                                        {/if}
                                        <MenuItem
                                            variant="destructive"
                                            onclick={() => {
                                                removeState.reset();
                                                void view.set({
                                                    dialog: "remove-backup-bucket",
                                                    bucket: bucket.id,
                                                });
                                            }}
                                        >
                                            Remove
                                        </MenuItem>
                                    </MenuPopup>
                                </Menu>
                            {/if}
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {/if}
</Frame>

<!-- Its own dialogs go by the same names as the ones below. -->
{#if view.volume.current}
    <ExternalVolumeSheet {clusterId} volume={view.volume.current} />
{:else if canManage && view.dialog.current === "add-backup-bucket"}
    <AddBucketDialog {clusterId} onclose={close} />
{:else if setup}
    <BackupDialog
        name={nameOf(setup)}
        {clusterId}
        target={setup.resourceId
            ? {
                  projectId: setup.projectId,
                  resourceId: setup.resourceId,
                  volume: setup.volume,
              }
            : { clusterId, volume: setup.volume }}
        postgres={setup.kind === "postgres"}
        {buckets}
        saved={setup.backup ?? setup.previous}
        enabled={setup.backup !== null}
        onclose={close}
    />
{:else if view.dialog.current === "restore" && restore?.volume.backup}
    <RestoreDialog
        name={nameOf(restore.volume)}
        backup={restore.volume.backup}
        runs={[restore.run]}
        runId={restore.run.id}
        onclose={close}
    />
{:else if view.dialog.current === "backup-many" && query.data}
    <BackupManyDialog
        {clusterId}
        {volumes}
        {buckets}
        onclose={close}
    />
{/if}

<ConfirmDialog
    bind:open={
        () =>
            canManage &&
            view.dialog.current === "remove-backup-bucket" &&
            selected !== undefined,
        (open) => {
            if (!open) close();
        }
    }
    title={`Remove ${selected?.name ?? "bucket"}?`}
    description="Clowder forgets the backups in it, so you can't restore them from here anymore. The bucket and its files stay at the provider unless it's empty. Save the recovery keys first if you may need them."
    confirmLabel="Remove bucket"
    pending={removeState.isPending}
    error={removeState.error?.message ?? ""}
    onconfirm={() => {
        if (selected)
            removeState.mutate({ clusterId, bucketId: selected.id });
    }}
/>
