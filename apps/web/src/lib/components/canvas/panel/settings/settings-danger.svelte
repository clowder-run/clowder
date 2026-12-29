<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import { Button } from "$lib/components/ui/button";
    import { createQuery } from "@tanstack/svelte-query";
    import { getCanvasActions } from "../../context";
    import type { CanvasResource } from "../../graph";

    let {
        resource,
        isBucket,
    }: { resource: CanvasResource; isBucket: boolean } = $props();

    const isSandbox = $derived(resource.type === "sandbox");

    const bucketQuery = createQuery(() =>
        orpc.buckets.get.queryOptions({
            input: {
                projectId: resource.projectId,
                resourceId: resource.id,
            },
            enabled: isBucket,
            retry: false,
        }),
    );

    const importedBucket = $derived(
        isBucket && bucketQuery.data?.managed === false,
    );

    const actions = getCanvasActions();

    const pendingDelete = $derived(
        actions.isPendingDelete(resource.id),
    );
</script>

<div>
    <h4 class="text-sm font-medium text-destructive-foreground">
        {resource.imported
            ? "Remove from canvas"
            : importedBucket
              ? "Disconnect bucket"
              : isBucket
                ? "Delete bucket"
                : isSandbox
                  ? "Destroy sandbox"
                  : "Delete resource"}
    </h4>
    <p class="mt-1 text-sm text-destructive-foreground">
        {#if resource.imported}
            Removes this workload from the project at once. It keeps
            running in the cluster as it is.
        {:else if pendingDelete}
            Staged for deletion. Deploying the staged changes removes
            it.
        {:else if isSandbox}
            Stops its container and removes it from the project once
            you deploy the change. Its volume is kept, so a new
            sandbox can reuse it.
        {:else if importedBucket}
            Disconnects this imported bucket from the project once you
            deploy the change. Any key Clowder created for it is
            revoked; the bucket and its objects are not deleted.
        {:else if isBucket}
            Revokes this bucket's keys and removes it from the project
            once you deploy the change. An empty bucket is deleted at
            the provider; one that still holds objects is kept.
        {:else}
            Removes its services from the cluster and its deployment
            history once you deploy the change. Volumes are kept.
        {/if}
    </p>
    {#if pendingDelete}
        <Button
            variant="outline"
            class="mt-4"
            onclick={() => actions.restore(resource.id)}
        >
            Undo delete
        </Button>
    {:else}
        <Button
            variant="destructive"
            class="mt-4"
            onclick={() => actions.remove(resource.id)}
        >
            {resource.imported
                ? "Remove from canvas"
                : importedBucket
                  ? "Disconnect bucket"
                  : isBucket
                    ? "Delete bucket"
                    : isSandbox
                      ? "Destroy sandbox"
                      : "Delete resource"}
        </Button>
    {/if}
</div>
