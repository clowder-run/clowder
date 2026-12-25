<!-- Which of a cluster's volumes and databases are backed up, and the buckets they go to. -->
<script lang="ts">
    import { resourceHref } from "$lib/api/hrefs";
    import { orpc, queryClient } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import BucketIcon from "$lib/components/shared/bucket-icon.svelte";
    import HardDrive from "$lib/components/shared/hard-drive-icon.svelte";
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
    import { Spinner } from "$lib/components/ui/spinner";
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
    import Calendar from "phosphor-svelte/lib/CalendarBlankIcon";
    import Clock from "phosphor-svelte/lib/ClockCounterClockwiseIcon";
    import Database from "phosphor-svelte/lib/DatabaseIcon";
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Pulse from "phosphor-svelte/lib/PulseIcon";
    import AddBucketDialog from "./add-bucket-dialog.svelte";
    import BackupManyDialog from "./backup-many-dialog.svelte";
    import { scheduleLabel } from "./backup-settings";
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
                    (backup && !backup.problem && !lastBackupAt),
            ) ||
            data?.buckets.some(
                ({ status }) =>
                    status === "provisioning" ||
                    status === "deleting",
            )
                ? 2_000
                : 30_000,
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

    const heads = [
        { label: "Name", icon: HardDrive },
        { label: "Bucket", icon: BucketIcon },
        { label: "Schedule", icon: Calendar },
        { label: "Last backup", icon: Clock },
        { label: "Status", icon: Pulse },
    ];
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
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    {#each heads as { label, icon: Icon } (label)}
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
                {#each volumes as item (`${item.resourceId}/${item.volume}`)}
                    <TableRow>
                        <TableCell class="min-w-44">
                            <span class="flex items-center gap-2.5">
                                {#if item.kind === "postgres" || item.unsupported}
                                    <Database
                                        class="size-4 shrink-0 text-muted-foreground"
                                    />
                                {:else}
                                    <HardDrive
                                        class="size-4 shrink-0 text-muted-foreground"
                                    />
                                {/if}
                                <span class="min-w-0">
                                    <a
                                        class="block truncate leading-5 font-medium hover:underline"
                                        href={resourceHref(
                                            item.projectId,
                                            item.resourceId,
                                            item.environmentId,
                                        )}
                                    >
                                        {item.resource} / {item.volume}
                                    </a>
                                    <span
                                        class="block truncate text-xs text-muted-foreground"
                                    >
                                        {item.project}
                                    </span>
                                </span>
                            </span>
                        </TableCell>
                        <TableCell>
                            {item.backup?.bucket ?? "–"}
                        </TableCell>
                        <TableCell>
                            {item.backup
                                ? scheduleLabel(item.backup)
                                : "–"}
                        </TableCell>
                        <TableCell>
                            {item.lastBackupAt
                                ? ago(item.lastBackupAt, Date.now())
                                : "–"}
                        </TableCell>
                        <TableCell>
                            {#if item.unsupported}
                                <Badge variant="secondary">
                                    Not supported yet
                                </Badge>
                            {:else if !item.backup}
                                <Badge variant="secondary">
                                    Not backed up
                                </Badge>
                            {:else if item.running}
                                <Badge variant="info">
                                    <Spinner class="size-3" />
                                    Backing up
                                </Badge>
                            {:else if item.backup.problem}
                                <Badge variant="error">Failing</Badge>
                                <span
                                    class="mt-1 block max-w-80 text-xs break-words whitespace-pre-line text-destructive-foreground"
                                >
                                    {item.backup.problem}
                                </span>
                            {:else if item.lastBackupAt}
                                <Badge variant="success">
                                    Backed up
                                </Badge>
                            {:else}
                                <Badge variant="info">Starting</Badge>
                            {/if}
                        </TableCell>
                    </TableRow>
                {/each}
                {#each former as item (item.id)}
                    <TableRow>
                        <TableCell class="min-w-44 font-medium">
                            {item.volume}
                        </TableCell>
                        <TableCell>{item.bucket}</TableCell>
                        <TableCell>
                            {item.expiresAt
                                ? `Until ${formatDate(item.expiresAt)}`
                                : "Kept"}
                        </TableCell>
                        <TableCell>
                            {item.lastBackupAt
                                ? ago(item.lastBackupAt, Date.now())
                                : "–"}
                        </TableCell>
                        <TableCell>
                            <span class="flex items-center gap-2">
                                <Badge variant="secondary">
                                    Resource deleted
                                </Badge>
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
            </TableBody>
        </Table>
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

{#if canManage && view.dialog.current === "add-backup-bucket"}
    <AddBucketDialog {clusterId} onclose={close} />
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
