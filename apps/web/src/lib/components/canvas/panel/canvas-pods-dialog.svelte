<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        Dialog,
        DialogContent,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { createQuery } from "@tanstack/svelte-query";

    let {
        open = $bindable(false),
        projectId,
        resourceId,
    }: {
        open?: boolean;
        projectId: string;
        resourceId: string;
    } = $props();

    // Fetched fresh on every opening, since pods restart and get replaced.
    const podsQuery = createQuery(() => ({
        ...orpc.resources.describePods.queryOptions({
            input: { projectId, resourceId },
        }),
        enabled: open,
        staleTime: 0,
    }));
</script>

<Dialog bind:open>
    <DialogContent class="max-w-3xl">
        <DialogHeader>
            <DialogTitle>Pods</DialogTitle>
        </DialogHeader>
        <DialogPanel class="space-y-6">
            {#if podsQuery.isPending}
                <Skeleton loading count={10} label="Loading pods">
                    <div class="h-5 font-mono text-xs">Name: web</div>
                </Skeleton>
            {:else if podsQuery.isError}
                <Alert variant="error">
                    <AlertDescription>
                        {podsQuery.error.message ||
                            "Unable to describe the pods."}
                    </AlertDescription>
                </Alert>
            {:else if podsQuery.data.length === 0}
                <p class="text-sm text-muted-foreground">
                    No pods are running. Deploy the resource to start
                    them.
                </p>
            {:else}
                {#each podsQuery.data as pod (pod.name)}
                    <pre
                        class="overflow-x-auto rounded-lg bg-muted p-4 font-mono text-xs leading-relaxed"
                        aria-label="Pod {pod.name}">{pod.description}</pre>
                {/each}
            {/if}
        </DialogPanel>
    </DialogContent>
</Dialog>
