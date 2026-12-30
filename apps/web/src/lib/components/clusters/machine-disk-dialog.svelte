<!-- What fills a machine's disk, and a way to get some of it back. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { HoldButton } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { bytes } from "$lib/observability";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import type { Machine } from "./cluster-machines-table.svelte";

    let {
        clusterId,
        machine,
        canManage,
        onclose,
    }: {
        clusterId: string;
        machine: Machine;
        canManage: boolean;
        onclose: () => void;
    } = $props();

    const input = $derived({ clusterId, machineId: machine.id });

    const usageQuery = createQuery(() =>
        orpc.cluster.getMachineDiskUsage.queryOptions({
            input,
            retry: false,
        }),
    );

    const cleanup = createMutation(() =>
        orpc.cluster.removeUnusedImages.mutationOptions({
            onSuccess: (usage) =>
                queryClient.setQueryData(
                    orpc.cluster.getMachineDiskUsage.queryKey({
                        input,
                    }),
                    usage,
                ),
            // Some may be gone even so. Not waited for: measuring takes long, and the error shows first.
            onError: () => void usageQuery.refetch(),
        }),
    );

    const usage = $derived(usageQuery.data);

    const parts = $derived.by(() => {
        if (!usage) return [];

        const unused = Math.min(
            usage.unusedImages.size,
            usage.images,
        );

        const kept = Math.min(
            usage.keptImages,
            usage.images - unused,
        );

        return [
            {
                label: "Images in use",
                size: usage.images - unused - kept,
                color: "bg-chart-1",
            },
            {
                label: "Unused images",
                size: unused,
                color: "bg-chart-2",
            },
            {
                label: "Built images to roll back to",
                size: kept,
                color: "bg-chart-1/50",
            },
            {
                label: "Volumes",
                size: usage.volumes,
                color: "bg-chart-3",
            },
            {
                label: "Containers",
                size: usage.containers,
                color: "bg-chart-4",
            },
            {
                label: "Build cache",
                size: usage.buildCache,
                color: "bg-chart-5",
            },
            {
                label: "Everything else",
                size: usage.other,
                color: "bg-muted-foreground",
            },
        ].filter(({ size }) => size > 0);
    });

    const error = $derived(usageQuery.error ?? cleanup.error);
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open && !cleanup.isPending) onclose();
        }
    }
>
    <DialogContent class="max-w-md">
        <DialogHeader>
            <DialogTitle>Disk usage of {machine.name}</DialogTitle>
        </DialogHeader>
        <DialogPanel class="space-y-4 text-sm">
            {#if error}
                <Alert variant="error" role="alert">
                    <AlertDescription>
                        {error.message}
                    </AlertDescription>
                </Alert>
            {/if}
            {#if usageQuery.isPending}
                <Skeleton
                    loading
                    label="Measuring the disk of {machine.name}"
                >
                    <div class="space-y-4">
                        <div class="h-2.5 rounded-full"></div>
                        {#each { length: 5 }, index (index)}
                            <p>What uses it and how much</p>
                        {/each}
                    </div>
                </Skeleton>
            {:else if usage}
                <div
                    class="flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-input"
                    aria-hidden="true"
                >
                    {#each parts as { label, size, color } (label)}
                        <span
                            class={color}
                            style:width="{(100 * size) /
                                usage.total}%"
                        ></span>
                    {/each}
                </div>
                <dl class="divide-y">
                    {#each parts as { label, size, color } (label)}
                        <div
                            class="flex items-center justify-between gap-6 py-2.5"
                        >
                            <dt class="flex items-center gap-2.5">
                                <span
                                    class={[
                                        "size-2 rounded-full",
                                        color,
                                    ]}
                                    aria-hidden="true"
                                ></span>
                                {label}
                            </dt>
                            <dd class="tabular-nums">
                                {bytes(size)}
                            </dd>
                        </div>
                    {/each}
                    <div
                        class="flex items-center justify-between gap-6 py-2.5 text-muted-foreground"
                    >
                        <dt>Free of {bytes(usage.total)}</dt>
                        <dd class="tabular-nums">
                            {bytes(usage.free)}
                        </dd>
                    </div>
                </dl>
                {#if usage.largestVolumes.length}
                    <div>
                        <h3 class="font-medium">Largest volumes</h3>
                        <ul class="mt-1 divide-y">
                            {#each usage.largestVolumes as volume (volume.name)}
                                <li
                                    class="flex items-baseline justify-between gap-6 py-2"
                                >
                                    <span
                                        class="min-w-0 truncate font-mono text-[13px]"
                                        title={volume.name}
                                    >
                                        {volume.name}
                                    </span>
                                    <span
                                        class="shrink-0 text-muted-foreground tabular-nums"
                                    >
                                        {bytes(volume.size)}
                                    </span>
                                </li>
                            {/each}
                        </ul>
                    </div>
                {/if}
            {/if}
        </DialogPanel>
        {#if canManage && usage?.unusedImages.count}
            <DialogFooter>
                <p
                    class="text-sm text-muted-foreground sm:me-auto sm:self-center"
                >
                    Frees about {bytes(usage.unusedImages.size)}
                </p>
                <HoldButton
                    variant="destructive"
                    loading={cleanup.isPending}
                    onhold={() => cleanup.mutate(input)}
                >
                    Hold to remove unused images
                </HoldButton>
            </DialogFooter>
        {/if}
    </DialogContent>
</Dialog>
