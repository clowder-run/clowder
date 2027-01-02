<!-- Restores a backup, or a moment between two, into a new volume or database. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogDescription,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Field } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Slider } from "$lib/components/ui/slider";
    import {
        ToggleGroup,
        ToggleGroupItem,
    } from "$lib/components/ui/toggle-group";
    import { logDateTime, toLocalDateInput } from "$lib/format";
    import type { BackupKind } from "@clowder/db/schema/index";
    import { createMutation } from "@tanstack/svelte-query";
    import { untrack } from "svelte";

    let {
        name,
        backup,
        runs,
        runId,
        onclose,
    }: {
        name: string;
        backup: {
            id: string;
            kind: BackupKind;
            external: boolean;
            pitrFrom: Date | null;
            pitrTo: Date | null;
        };
        /** The backups to pick from, latest first. */
        runs: { id: string; startedAt: Date }[];
        /** Starts on this backup; without it, on a point in time when there is one. */
        runId: string | null;
        onclose: () => void;
    } = $props();

    // One no resource has comes back without a service to run on it.
    const asVolume = $derived(
        backup.external || backup.kind === "volume",
    );

    // Fixed while the dialog is open: the end moves every minute.
    // A backup made since the log was last sent isn't covered by it yet.
    const range = untrack(() =>
        backup.pitrFrom &&
        backup.pitrTo &&
        backup.pitrTo.getTime() - backup.pitrFrom.getTime() > 1000
            ? {
                  from: Math.ceil(backup.pitrFrom.getTime() / 1000),
                  to: Math.floor(backup.pitrTo.getTime() / 1000),
              }
            : null,
    );

    let byTime = $state(untrack(() => range !== null && !runId));

    let run = $state(untrack(() => runId ?? runs[0]?.id ?? ""));

    let seconds = $state(range?.to ?? 0);

    let newName = $state(
        untrack(() => `${name}-restored`.slice(0, 100)),
    );

    const inRange = $derived(
        range !== null &&
            seconds >= range.from &&
            seconds <= range.to,
    );

    const items = $derived(
        runs.map(({ id, startedAt }) => ({
            value: id,
            label: logDateTime(startedAt.getTime()),
        })),
    );

    const restoreState = createMutation(() =>
        orpc.backups.restore.mutationOptions({
            onSuccess: async () => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.backups.key(),
                });
                onclose();
            },
        }),
    );

    function submit(event: SubmitEvent) {
        event.preventDefault();

        if (restoreState.isPending) return;

        restoreState.mutate({
            backupId: backup.id,
            name: newName,
            ...(byTime
                ? { target: new Date(seconds * 1000).toISOString() }
                : { runId: run }),
        });
    }
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open && !restoreState.isPending) onclose();
        }
    }
>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle class="truncate">Restore {name}</DialogTitle>
            <DialogDescription>
                Restores into a new {asVolume
                    ? "volume"
                    : "database"}. The current one isn't changed.
            </DialogDescription>
        </DialogHeader>
        <DialogPanel>
            <form
                id="restore-form"
                class="space-y-4"
                aria-busy={restoreState.isPending}
                onsubmit={submit}
            >
                {#if restoreState.error}
                    <Alert variant="error" role="alert">
                        <AlertDescription>
                            {restoreState.error.message}
                        </AlertDescription>
                    </Alert>
                {/if}
                {#if range}
                    <ToggleGroup
                        variant="outline"
                        size="sm"
                        aria-label="Restore from"
                        value={[byTime ? "time" : "backup"]}
                        onValueChange={(next) => {
                            if (next[0]) byTime = next[0] === "time";
                        }}
                    >
                        <ToggleGroupItem value="time">
                            Point in time
                        </ToggleGroupItem>
                        <ToggleGroupItem value="backup">
                            Backup
                        </ToggleGroupItem>
                    </ToggleGroup>
                {/if}
                {#if byTime && range}
                    <Field>
                        <Label for="restore-time" required>
                            Time
                        </Label>
                        <Input
                            id="restore-time"
                            type="datetime-local"
                            step="1"
                            required
                            min={toLocalDateInput(
                                new Date(range.from * 1000),
                            )}
                            max={toLocalDateInput(
                                new Date(range.to * 1000),
                            )}
                            disabled={restoreState.isPending}
                            bind:value={
                                () =>
                                    toLocalDateInput(
                                        new Date(seconds * 1000),
                                    ),
                                (value) => {
                                    const time = Date.parse(value);

                                    if (!Number.isNaN(time))
                                        seconds = Math.floor(
                                            time / 1000,
                                        );
                                }
                            }
                        />
                    </Field>
                    <div class="space-y-2">
                        <Slider
                            aria-label="Time"
                            min={range.from}
                            max={range.to}
                            step={1}
                            disabled={restoreState.isPending}
                            bind:value={
                                () => seconds,
                                (value) => (seconds = Number(value))
                            }
                        />
                        <div
                            class="flex justify-between text-xs text-muted-foreground"
                        >
                            <span>
                                {logDateTime(range.from * 1000)}
                            </span>
                            <span>
                                {logDateTime(range.to * 1000)}
                            </span>
                        </div>
                    </div>
                {:else}
                    <Field>
                        <Label for="restore-run" required>
                            Backup
                        </Label>
                        <Select
                            value={run}
                            {items}
                            disabled={restoreState.isPending}
                            onValueChange={(value) =>
                                (run = value ?? run)}
                        >
                            <SelectTrigger id="restore-run">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {#each items as item (item.value)}
                                    <SelectItem
                                        value={item.value}
                                        label={item.label}
                                    >
                                        {item.label}
                                    </SelectItem>
                                {/each}
                            </SelectContent>
                        </Select>
                    </Field>
                {/if}
                <Field>
                    <Label for="restore-name" required>
                        {asVolume
                            ? "New volume name"
                            : "New database name"}
                    </Label>
                    <Input
                        id="restore-name"
                        autocomplete="off"
                        maxlength={100}
                        required
                        disabled={restoreState.isPending}
                        bind:value={newName}
                    />
                </Field>
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                disabled={restoreState.isPending}
                onclick={onclose}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="restore-form"
                disabled={byTime ? !inRange : !run}
                loading={restoreState.isPending}
            >
                Restore
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
