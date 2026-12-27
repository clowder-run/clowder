<!-- What one backup printed, followed while it runs. Stacked on the panel its Backups tab is in. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import CanvasLogTable from "$lib/components/canvas/panel/canvas-log-table.svelte";
    import HardDrive from "$lib/components/shared/hard-drive-icon.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { Spinner } from "$lib/components/ui/spinner";
    import { logsAsText } from "$lib/deployments/log-text";
    import { logDateTime, logTime } from "$lib/format";
    import { classifyLog, type LogRow } from "$lib/resources/logs";
    import { downloadText } from "$lib/utils";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import Download from "phosphor-svelte/lib/DownloadSimpleIcon";
    import X from "phosphor-svelte/lib/XIcon";

    let {
        projectId,
        resourceId,
        volume,
        runId,
        name,
        icon = null,
        onclose,
    }: {
        projectId: string;
        resourceId: string;
        /** Left out, it's the volume a database keeps its data in. */
        volume?: string;
        runId: string;
        name: string;
        icon?: string | null;
        onclose: () => void;
    } = $props();

    const backupsQuery = createQuery(() => ({
        ...orpc.backups.get.queryOptions({
            input: { projectId, resourceId, volume },
        }),
        refetchInterval: ({ state: { data } }) =>
            data?.runs.some(
                ({ id, status }) =>
                    id === runId && status === "running",
            )
                ? 2_000
                : false,
    }));

    const run = $derived(
        backupsQuery.data?.runs.find(({ id }) => id === runId),
    );

    const running = $derived(run?.status === "running");

    const query = createQuery(() => ({
        ...orpc.backups.logs.queryOptions({
            input: { backupId: run?.backupId ?? "", runId },
        }),
        enabled: run !== undefined,
        // Old backups are still being removed for a while after it finished.
        refetchInterval: ({ state: { error } }) =>
            running
                ? 2_000
                : error ||
                    Date.now() - (run?.finishedAt?.getTime() ?? 0) >
                        600_000
                  ? false
                  : 10_000,
        retry: false,
    }));

    const rows = $derived(
        (query.data ?? "")
            .split("\n")
            .flatMap((line, id): LogRow[] => {
                const cut = line.indexOf(" ");
                const timestamp = line.slice(0, cut);
                const time = Date.parse(timestamp);

                if (cut < 0 || Number.isNaN(time)) return [];

                const message = line.slice(cut + 1);

                return [
                    {
                        id,
                        key: String(id),
                        time,
                        timestamp,
                        message,
                        level: classifyLog(message),
                    },
                ];
            }),
    );

    const stopState = createMutation(() =>
        orpc.backups.stop.mutationOptions({
            onSettled: () =>
                queryClient.invalidateQueries({
                    queryKey: orpc.backups.key(),
                }),
        }),
    );

    const error = $derived(
        stopState.error?.message ??
            backupsQuery.error?.message ??
            query.error?.message ??
            (backupsQuery.data && !run
                ? "This backup no longer exists."
                : null),
    );

    let wrap = $state(true);
</script>

<div class="flex h-full min-h-0 flex-col">
    <header
        class="flex items-center gap-3 border-b px-5 pt-6 pb-6 sm:px-12 sm:pt-12"
    >
        {#if icon}
            <img
                src={icon}
                alt=""
                aria-hidden="true"
                class="size-8 shrink-0 object-contain"
            />
        {:else}
            <HardDrive
                class="size-8 shrink-0"
                weight="regular"
                aria-hidden="true"
            />
        {/if}
        <h2 class="min-w-0 truncate text-2xl font-semibold">
            {name}
            {#if run}
                <span
                    class="text-lg font-normal text-muted-foreground"
                >
                    / {logDateTime(run.startedAt.getTime())}
                </span>
            {/if}
        </h2>
        <span role="status">
            {#if running}
                <Badge variant="info">
                    <Spinner aria-hidden="true" />
                    Running
                </Badge>
            {:else if run?.status === "failed"}
                <Badge variant="error">Failed</Badge>
            {:else if run?.status === "stopped"}
                <Badge variant="secondary">Stopped</Badge>
            {:else if run}
                <Badge variant="success">Completed</Badge>
            {/if}
        </span>
        <span class="ml-auto"></span>
        {#if run && running}
            <Button
                size="sm"
                variant="destructive-outline"
                loading={stopState.isPending}
                onclick={() =>
                    stopState.mutate({
                        backupId: run.backupId,
                        runId,
                    })}
            >
                Stop
            </Button>
        {/if}
        <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Download logs"
            title="Download logs"
            disabled={!rows.length}
            onclick={() =>
                downloadText(
                    `backup-${runId}.log`,
                    logsAsText(rows) + "\n",
                )}
        >
            <Download class="size-4" aria-hidden="true" />
        </Button>
        <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Close backup logs"
            onclick={onclose}
        >
            <X class="size-4" aria-hidden="true" />
        </Button>
    </header>

    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
        {#if error}
            <div class="p-6">
                <Alert variant="error" role="alert">
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            </div>
        {/if}
        {#if query.data !== undefined}
            <CanvasLogTable
                logs={rows}
                label="Backup log"
                timeChars={13}
                formatTime={logTime}
                bind:wrap
            />
        {:else if !error}
            <div class="p-6">
                <Skeleton loading label="Loading the backup's log">
                    <p class="h-64 text-xs">Log</p>
                </Skeleton>
            </div>
        {/if}
    </div>
</div>
