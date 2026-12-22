<script lang="ts">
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
    import ClusterSourcePicker, {
        type ClusterSource,
    } from "./cluster-source-picker.svelte";
    import CreateClusterForm from "./create-cluster-form.svelte";
    import CreateKubernetesClusterForm from "./create-kubernetes-cluster-form.svelte";
    import ProvisionClusterForm from "./provision-cluster-form.svelte";

    let {
        open = $bindable(false),
        source = $bindable<ClusterSource>("server"),
        onprovision,
        onconnect,
    }: {
        open?: boolean;
        source?: ClusterSource;
        onprovision: (clusterId: string) => void;
        onconnect?: () => void;
    } = $props();

    let pending = $state(false);

    let canSubmit = $state(false);

    const formIds: Record<ClusterSource, string> = {
        server: "provision-cluster-form",
        connect: "create-cluster-form",
        kubernetes: "create-kubernetes-cluster-form",
    };

    function connected() {
        if (onconnect) onconnect();
        else open = false;
    }
</script>

<Dialog bind:open>
    <DialogContent class="sm:max-w-2xl">
        <DialogHeader>
            <DialogTitle>Add cluster</DialogTitle>
            <DialogDescription>
                Choose how you want to add a cluster for your
                projects.
            </DialogDescription>
        </DialogHeader>
        <DialogPanel class="space-y-5">
            <ClusterSourcePicker
                bind:value={source}
                disabled={pending}
            />
            {#if source === "server"}
                <ProvisionClusterForm
                    formId={formIds.server}
                    bind:pending
                    bind:canSubmit
                    oncreated={onprovision}
                />
            {:else if source === "kubernetes"}
                <CreateKubernetesClusterForm
                    formId={formIds.kubernetes}
                    bind:pending
                    bind:canSubmit
                    oncreated={connected}
                />
            {:else}
                <CreateClusterForm
                    formId={formIds.connect}
                    bind:pending
                    bind:canSubmit
                    oncreated={connected}
                />
            {/if}
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                disabled={pending}
                onclick={() => {
                    open = false;
                }}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form={formIds[source]}
                loading={pending}
                disabled={!canSubmit}
            >
                {source === "server" ? "Continue" : "Connect cluster"}
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
