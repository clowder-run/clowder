<!-- What one backup printed, followed while it runs. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import CanvasLogTable from "$lib/components/canvas/panel/canvas-log-table.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { logsAsText } from "$lib/deployments/log-text";
    import { logDateTime, logTime } from "$lib/format";
    import { classifyLog, type LogRow } from "$lib/resources/logs";
    import { downloadText } from "$lib/utils";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";

    let {
        run,
        onclose,
    }: {
        run: {
            id: string;
            backupId: string;
            status: "running" | "completed" | "failed" | "stopped";
            startedAt: Date;
        };
        onclose: () => void;
    } = $props();

    const running = $derived(run.status === "running");

    const query = createQuery(() => ({
        ...orpc.backups.logs.queryOptions({
            input: { backupId: run.backupId, runId: run.id },
        }),
        // Old backups are still being removed for a while after it finished.
        refetchInterval: ({ state: { error } }) =>
            running ? 2_000 : error ? false : 10_000,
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

    const error = $derived(stopState.error ?? query.error);

    let wrap = $state(true);
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open) onclose();
        }
    }
>
    <DialogContent class="h-[min(40rem,85vh)] sm:max-w-3xl">
        <DialogHeader>
            <DialogTitle class="flex items-center gap-3">
                Backup of {logDateTime(run.startedAt.getTime())}
                {#if running}
                    <Badge variant="info">Running</Badge>
                {:else if run.status === "failed"}
                    <Badge variant="error">Failed</Badge>
                {:else if run.status === "stopped"}
                    <Badge variant="secondary">Stopped</Badge>
                {/if}
            </DialogTitle>
        </DialogHeader>
        <div class="flex min-h-0 flex-1 flex-col border-t">
            {#if error}
                <div class="p-4">
                    <Alert variant="error" role="alert">
                        <AlertDescription>
                            {error.message}
                        </AlertDescription>
                    </Alert>
                </div>
            {/if}
            {#if query.isPending}
                <Skeleton loading label="Loading the backup's log">
                    <p class="m-4 h-64 text-xs">Log</p>
                </Skeleton>
            {:else if query.data !== undefined}
                <CanvasLogTable
                    logs={rows}
                    label="Backup log"
                    timeChars={13}
                    formatTime={logTime}
                    bind:wrap
                />
            {/if}
        </div>
        <DialogFooter>
            <Button
                variant="outline"
                disabled={!rows.length}
                onclick={() =>
                    downloadText(
                        `backup-${run.id}.log`,
                        logsAsText(rows) + "\n",
                    )}
            >
                Download
            </Button>
            {#if running}
                <Button
                    variant="destructive"
                    loading={stopState.isPending}
                    onclick={() =>
                        stopState.mutate({
                            backupId: run.backupId,
                            runId: run.id,
                        })}
                >
                    Stop backup
                </Button>
            {:else}
                <Button onclick={onclose}>Close</Button>
            {/if}
        </DialogFooter>
    </DialogContent>
</Dialog>
