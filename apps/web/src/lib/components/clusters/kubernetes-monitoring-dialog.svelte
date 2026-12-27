<script lang="ts">
    import CodeEditor from "$lib/components/shared/code-editor.svelte";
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
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { orpc } from "$lib/api/orpc";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Copy from "$lib/lunicons/CopyIcon.svelte";
    import Info from "$lib/lunicons/InfoIcon.svelte";
    import { createQuery } from "@tanstack/svelte-query";
    import ConnectionField from "./connection-field.svelte";

    let {
        open = $bindable(false),
        clusterId,
    }: {
        open?: boolean;
        clusterId: string;
    } = $props();

    // Rendered with the cluster's GreptimeDB password, so it's only fetched while open.
    const components = createQuery(() =>
        orpc.cluster.getMonitoringComponents.queryOptions({
            input: { clusterId },
            enabled: open,
            staleTime: Infinity,
        }),
    );

    let copied = $state(false);

    async function copy() {
        if (!components.data) return;

        try {
            await navigator.clipboard.writeText(components.data);
        } catch {
            return;
        }

        copied = true;
        setTimeout(() => (copied = false), 1500);
    }
</script>

<Dialog bind:open>
    <DialogContent class="max-w-4xl">
        <DialogHeader>
            <DialogTitle>Install monitoring</DialogTitle>
            <DialogDescription>
                GreptimeDB, Alloy and kube-state-metrics in
                clowder-system collect metrics and logs for this
                cluster. Apply them, then reload the cluster's page.
            </DialogDescription>
        </DialogHeader>
        <DialogPanel>
            {#if components.isError}
                <Alert variant="error">
                    <Info aria-hidden="true" />
                    <AlertDescription>
                        {components.error.message ||
                            "Could not render the components."}
                    </AlertDescription>
                </Alert>
            {:else}
                <div class="space-y-4">
                    <Skeleton
                        loading={components.isPending}
                        label="Rendering components"
                    >
                        <div
                            class="h-[45vh] min-h-48 overflow-hidden rounded-xl"
                        >
                            <CodeEditor
                                value={components.data ?? ""}
                                label="clowder-components.yaml"
                                fill
                                readOnly
                            />
                        </div>
                    </Skeleton>
                    <ConnectionField
                        label="Apply it"
                        value="kubectl apply -f clowder-components.yaml"
                    />
                </div>
            {/if}
        </DialogPanel>
        <DialogFooter>
            <Button variant="outline" onclick={() => (open = false)}>
                Close
            </Button>
            <Button disabled={!components.data} onclick={copy}>
                {#if copied}
                    <Check aria-hidden="true" />
                {:else}
                    <Copy aria-hidden="true" />
                {/if}
                Copy clowder-components.yaml
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
