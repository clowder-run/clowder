<!-- The backups of a volume no resource has, which has no panel on a canvas to show them in. -->
<script lang="ts">
    import {
        Sheet,
        SheetHeader,
        SheetPanel,
        SheetPopup,
        SheetTitle,
    } from "$lib/components/ui/sheet";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import BackupLogs from "./backup-logs.svelte";
    import BackupsTab from "./backups-tab.svelte";

    let { clusterId, volume }: { clusterId: string; volume: string } =
        $props();

    const view = useQueryStates(
        {
            volume: parseAsString,
            backup: parseAsString,
            dialog: parseAsString,
            run: parseAsString,
        },
        { shallow: true, scroll: false },
    );

    const target = $derived({ clusterId, volume });

    // From a log back to the backups first, like on the canvas.
    function close() {
        void view.set(view.backup.current ? { backup: null } : null);
    }
</script>

<Sheet
    bind:open={
        () => true,
        (open) => {
            if (!open) close();
        }
    }
>
    <SheetPopup
        class="max-w-3xl"
        aria-label="Backups of {volume}"
        showCloseButton={!view.backup.current}
    >
        {#if view.backup.current}
            <BackupLogs
                {target}
                runId={view.backup.current}
                name={volume}
                onclose={close}
            />
        {:else}
            <SheetHeader>
                <SheetTitle class="truncate pe-8">
                    {volume}
                </SheetTitle>
            </SheetHeader>
            <SheetPanel>
                <BackupsTab {target} name={volume} />
            </SheetPanel>
        {/if}
    </SheetPopup>
</Sheet>
