<script lang="ts">
    import StoredMetricsSelect from "./stored-metrics-select.svelte";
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
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { Label } from "$lib/components/ui/label";
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        DEFAULT_STORED_METRICS,
        type StoredMetrics,
    } from "@clowder/uncloud/stored-metrics";
    import Info from "$lib/lunicons/InfoIcon.svelte";
    import { createMutation } from "@tanstack/svelte-query";
    import { watch } from "runed";

    let {
        open = $bindable(false),
        clusterId,
        current,
    }: {
        open?: boolean;
        clusterId: string;
        current: StoredMetrics;
    } = $props();

    let stored = $state<StoredMetrics>(DEFAULT_STORED_METRICS);

    watch(
        () => open,
        (isOpen, wasOpen) => {
            if (isOpen && wasOpen !== true) {
                stored = current;
                updateMutationState.reset();
            }
        },
    );

    const updateMutationState = createMutation(() =>
        orpc.cluster.updateStoredMetrics.mutationOptions({
            onSuccess: (_data, variables) => {
                // Removed, since the form that initializes again fills in cached ones for good.
                queryClient.removeQueries({
                    queryKey:
                        orpc.cluster.getInitializationOptions.key(),
                });
                void queryClient.invalidateQueries({
                    queryKey: orpc.cluster.getCluster.queryKey({
                        input: { clusterId: variables.clusterId },
                    }),
                });
                void queryClient.invalidateQueries({
                    queryKey: orpc.resources.key(),
                });

                if (clusterId === variables.clusterId) open = false;
            },
        }),
    );

    function submit(event: SubmitEvent) {
        event.preventDefault();

        if (updateMutationState.isPending) return;

        updateMutationState.mutate({
            clusterId,
            storedMetrics: stored,
        });
    }
</script>

<Dialog bind:open>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>Change stored metrics</DialogTitle>
            <DialogDescription>
                Redeploys the monitoring collector. Existing data
                stays; metrics left out are missing from then on.
            </DialogDescription>
        </DialogHeader>

        <DialogPanel>
            {#if updateMutationState.error}
                <Alert variant="error" class="mb-4">
                    <Info aria-hidden="true" />
                    <AlertDescription>
                        {updateMutationState.error.message}
                    </AlertDescription>
                </Alert>
            {/if}

            <form
                id="stored-metrics-form"
                method="POST"
                onsubmit={submit}
                aria-busy={updateMutationState.isPending}
            >
                <Field>
                    <Label for="stored-metrics" required>
                        Stored metrics
                    </Label>
                    <StoredMetricsSelect
                        id="stored-metrics"
                        bind:value={stored}
                    />
                    <FieldDescription>
                        Applies to host and container metrics. Your
                        own exporters are always stored whole.
                    </FieldDescription>
                </Field>
            </form>
        </DialogPanel>

        <DialogFooter>
            <Button
                variant="outline"
                disabled={updateMutationState.isPending}
                onclick={() => {
                    open = false;
                }}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="stored-metrics-form"
                loading={updateMutationState.isPending}
                disabled={stored === current}
            >
                Save metrics
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
