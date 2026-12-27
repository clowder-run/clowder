<!-- On a volume's tray: a spinner while it's backed up, a warning while its backups fail. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import { Spinner } from "$lib/components/ui/spinner";
    import { createQuery } from "@tanstack/svelte-query";
    import Warning from "$lib/lunicons/AlertTriangleIcon.svelte";

    let {
        resource,
        volume,
    }: {
        resource: {
            id: string;
            projectId: string;
            environmentId: string;
        };
        volume: string;
    } = $props();

    // Every tray of the canvas asks the same, so it's fetched once.
    const query = createQuery(() =>
        orpc.backups.active.queryOptions({
            input: {
                projectId: resource.projectId,
                environmentId: resource.environmentId,
            },
            refetchInterval: 10_000,
        }),
    );

    const backup = $derived(
        query.data?.find(
            (item) =>
                item.resourceId === resource.id &&
                item.volume === volume,
        ),
    );
</script>

{#if backup?.running}
    <Spinner class="size-4" aria-label="Backing up" />
{:else if backup?.problem}
    <span title={backup.problem}>
        <Warning
            class="size-4 text-destructive-foreground"
            aria-label="Backups are failing"
        />
    </span>
{/if}
