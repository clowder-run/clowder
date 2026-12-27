<script lang="ts">
    import ScrapeIntervalSelect from "./scrape-interval-select.svelte";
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
        DEFAULT_SCRAPE_INTERVAL,
        type ScrapeInterval,
    } from "@clowder/uncloud/scrape-interval";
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
        current: ScrapeInterval;
    } = $props();

    let seconds = $state<ScrapeInterval>(DEFAULT_SCRAPE_INTERVAL);

    watch(
        () => open,
        (isOpen, wasOpen) => {
            if (isOpen && wasOpen !== true) {
                seconds = current;
                updateMutationState.reset();
            }
        },
    );

    const updateMutationState = createMutation(() =>
        orpc.cluster.updateScrapeInterval.mutationOptions({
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
                    queryKey:
                        orpc.cluster.listObservableClusters.key(),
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
            scrapeIntervalSeconds: seconds,
        });
    }
</script>

<Dialog bind:open>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>Change scrape interval</DialogTitle>
            <DialogDescription>
                Redeploys the monitoring collector. Existing data
                stays; new samples arrive at the new interval.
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
                id="scrape-interval-form"
                method="POST"
                onsubmit={submit}
                aria-busy={updateMutationState.isPending}
            >
                <Field>
                    <Label for="scrape-interval" required>
                        Scrape interval
                    </Label>
                    <ScrapeIntervalSelect
                        id="scrape-interval"
                        bind:value={seconds}
                    />
                    <FieldDescription>
                        How often every machine's metrics are
                        collected.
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
                form="scrape-interval-form"
                loading={updateMutationState.isPending}
                disabled={seconds === current}
            >
                Save interval
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
