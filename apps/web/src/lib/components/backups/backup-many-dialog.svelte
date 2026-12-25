<!-- Sets up the same backups for many of a cluster's volumes and databases. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import HardDrive from "$lib/components/shared/hard-drive-icon.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import { Checkbox } from "$lib/components/ui/checkbox";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import type { BackupKind } from "@clowder/db/schema/index";
    import { createMutation } from "@tanstack/svelte-query";
    import Database from "phosphor-svelte/lib/DatabaseIcon";
    import { untrack } from "svelte";
    import { SvelteSet } from "svelte/reactivity";
    import BackupFields from "./backup-fields.svelte";
    import {
        type BackupBucket,
        type BackupSettings,
        initialSettings,
        scheduleLabel,
    } from "./backup-settings";

    type Volume = {
        projectId: string;
        resourceId: string;
        resource: string;
        project: string;
        volume: string;
        kind: BackupKind;
        unsupported: string | null;
        backup: BackupSettings | null;
    };

    let {
        clusterId,
        volumes,
        buckets,
        onclose,
    }: {
        clusterId: string;
        volumes: Volume[];
        buckets: BackupBucket[];
        onclose: () => void;
    } = $props();

    const keyOf = ({ resourceId, volume }: Volume) =>
        `${resourceId}/${volume}`;

    const supported = $derived(
        volumes.filter((volume) => !volume.unsupported),
    );

    // Starts with what isn't backed up. Ticking another replaces its settings.
    const picked = new SvelteSet(
        untrack(() =>
            supported.flatMap((volume) =>
                volume.backup ? [] : [keyOf(volume)],
            ),
        ),
    );

    let settings = $state(untrack(() => initialSettings(buckets)));

    const saveState = createMutation(() =>
        orpc.backups.saveMany.mutationOptions({
            onSuccess: async () => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.backups.key(),
                });
                onclose();
            },
        }),
    );

    const chosen = $derived(
        supported.filter((volume) => picked.has(keyOf(volume))),
    );

    const all = $derived(
        supported.length > 0 && chosen.length === supported.length,
    );

    function toggle(volume: Volume, checked: boolean) {
        if (checked) picked.add(keyOf(volume));
        else picked.delete(keyOf(volume));
    }

    function submit(event: SubmitEvent) {
        event.preventDefault();

        if (saveState.isPending) return;

        saveState.mutate({
            clusterId,
            ...settings,
            volumes: chosen.map(
                ({ projectId, resourceId, volume }) => ({
                    projectId,
                    resourceId,
                    volume,
                }),
            ),
        });
    }
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open && !saveState.isPending) onclose();
        }
    }
>
    <DialogContent class="sm:max-w-lg">
        <DialogHeader>
            <DialogTitle>Set up backups</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="backup-many-form"
                class="space-y-4"
                aria-busy={saveState.isPending}
                onsubmit={submit}
            >
                {#if saveState.error}
                    <Alert variant="error" role="alert">
                        <AlertDescription>
                            {saveState.error.message}
                        </AlertDescription>
                    </Alert>
                {/if}
                <ul
                    class="max-h-80 divide-y overflow-y-auto rounded-xl border bg-background text-sm"
                >
                    <li>
                        <label
                            class="flex cursor-pointer items-center gap-3 px-3 py-2.5"
                        >
                            <Checkbox
                                checked={all}
                                indeterminate={!all &&
                                    chosen.length > 0}
                                disabled={saveState.isPending}
                                onCheckedChange={(checked) => {
                                    for (const volume of supported)
                                        toggle(volume, checked);
                                }}
                            />
                            <span class="flex-1 font-medium">
                                Select all
                            </span>
                            <span
                                class="text-xs text-muted-foreground"
                            >
                                {chosen.length} selected
                            </span>
                        </label>
                    </li>
                    {#each volumes as volume (keyOf(volume))}
                        <li>
                            <label
                                class={[
                                    "flex items-center gap-3 px-3 py-2",
                                    volume.unsupported
                                        ? "opacity-50"
                                        : "cursor-pointer",
                                ]}
                            >
                                <Checkbox
                                    checked={picked.has(
                                        keyOf(volume),
                                    )}
                                    disabled={saveState.isPending ||
                                        volume.unsupported !== null}
                                    onCheckedChange={(checked) =>
                                        toggle(volume, checked)}
                                />
                                {#if volume.kind !== "volume" || volume.unsupported}
                                    <Database
                                        class="size-4 shrink-0 text-muted-foreground"
                                    />
                                {:else}
                                    <HardDrive
                                        class="size-4 shrink-0 text-muted-foreground"
                                    />
                                {/if}
                                <span class="min-w-0 flex-1">
                                    <span
                                        class="block truncate leading-5 font-medium"
                                    >
                                        {volume.resource} / {volume.volume}
                                    </span>
                                    <span
                                        class="block truncate text-xs text-muted-foreground"
                                    >
                                        {volume.project}
                                    </span>
                                </span>
                                <span
                                    class="shrink-0 text-xs text-muted-foreground"
                                >
                                    {volume.unsupported
                                        ? "Not supported yet"
                                        : volume.backup
                                          ? scheduleLabel(
                                                volume.backup,
                                            )
                                          : "Not backed up"}
                                </span>
                            </label>
                        </li>
                    {/each}
                </ul>
                <BackupFields
                    {clusterId}
                    {buckets}
                    postgres={chosen.some(
                        ({ kind }) => kind === "postgres",
                    )}
                    volumes={chosen.some(
                        ({ kind }) => kind !== "postgres",
                    )}
                    bind:settings
                    disabled={saveState.isPending}
                />
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                disabled={saveState.isPending}
                onclick={onclose}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="backup-many-form"
                disabled={!chosen.length || !settings.bucketId}
                loading={saveState.isPending}
            >
                Back up {chosen.length}
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
