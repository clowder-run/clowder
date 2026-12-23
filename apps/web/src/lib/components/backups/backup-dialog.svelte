<!-- Sets up one volume's backups, or changes them. -->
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
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { createMutation } from "@tanstack/svelte-query";
    import { untrack } from "svelte";
    import BackupFields from "./backup-fields.svelte";
    import {
        type BackupBucket,
        type BackupSettings,
        initialSettings,
    } from "./backup-settings";

    let {
        name,
        clusterId,
        target,
        postgres,
        buckets,
        saved,
        enabled,
        onclose,
    }: {
        name: string;
        clusterId: string;
        target: {
            projectId: string;
            resourceId: string;
            volume: string;
        };
        postgres: boolean;
        buckets: BackupBucket[];
        /** What it starts from: how it's backed up, or was before it was turned off. */
        saved: BackupSettings | null;
        enabled: boolean;
        onclose: () => void;
    } = $props();

    // Mounted per opening, so the fields start from what was saved then.
    let settings = $state(
        untrack(() => initialSettings(buckets, saved)),
    );

    const saveState = createMutation(() =>
        orpc.backups.save.mutationOptions({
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

        if (!saveState.isPending)
            saveState.mutate({ ...target, ...settings });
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
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle class="truncate">Back up {name}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="backup-form"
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
                <BackupFields
                    {clusterId}
                    {buckets}
                    {postgres}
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
                form="backup-form"
                disabled={!settings.bucketId}
                loading={saveState.isPending}
            >
                {enabled ? "Save" : "Turn on backups"}
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
