<script lang="ts">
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
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import { orpc, queryClient } from "$lib/api/orpc";
    import Info from "$lib/lunicons/InfoIcon.svelte";
    import { createMutation } from "@tanstack/svelte-query";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import { watch } from "runed";

    let {
        clusterId,
        currentUrl,
    }: {
        clusterId: string;
        currentUrl: string | null;
    } = $props();

    const dialog = useQueryState(
        "dialog",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const open = $derived(dialog.current === "sidecar");

    let sidecarUrl = $state("");

    let sidecarToken = $state("");

    const updateMutation = createMutation(() =>
        orpc.cluster.updateSidecar.mutationOptions({
            onSuccess: async (_data, variables) => {
                await Promise.all([
                    queryClient.invalidateQueries({
                        queryKey: orpc.cluster.getCluster.queryKey({
                            input: { clusterId: variables.clusterId },
                        }),
                    }),
                    queryClient.invalidateQueries({
                        queryKey:
                            orpc.cluster.listClusters.queryKey(),
                    }),
                    queryClient.invalidateQueries({
                        queryKey:
                            orpc.cluster.getInitializationOptions.queryKey(
                                {
                                    input: {
                                        clusterId:
                                            variables.clusterId,
                                    },
                                },
                            ),
                    }),
                ]);

                if (clusterId === variables.clusterId)
                    void dialog.set(null);
            },
        }),
    );

    watch(
        () => open,
        (isOpen) => {
            if (!isOpen) return;

            sidecarUrl = currentUrl ?? "";
            sidecarToken = "";
            updateMutation.reset();
        },
    );

    // The server never sends the saved token to another URL.
    const tokenRequired = $derived(
        sidecarUrl.trim().replace(/\/+$/u, "") !==
            currentUrl?.replace(/\/+$/u, ""),
    );

    const canSubmit = $derived(
        Boolean(sidecarUrl.trim()) &&
            (!tokenRequired || Boolean(sidecarToken.trim())) &&
            !updateMutation.isPending,
    );

    const errorMessage = $derived(
        updateMutation.error
            ? updateMutation.error.message ||
                  "Unable to update sidecar connection."
            : "",
    );

    function submit(event: SubmitEvent) {
        event.preventDefault();

        if (!canSubmit) return;

        const token = sidecarToken.trim();

        updateMutation.mutate({
            clusterId,
            sidecarUrl: sidecarUrl.trim(),
            sidecarToken: token || undefined,
        });
    }
</script>

<Dialog
    bind:open={
        () => open,
        (value) => {
            if (!value && open) void dialog.set(null);
        }
    }
>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>Sidecar connection</DialogTitle>
            <DialogDescription>
                Update how Clowder reaches this cluster's sidecar. The
                connection is checked before saving.
            </DialogDescription>
        </DialogHeader>

        <DialogPanel>
            {#if errorMessage}
                <Alert variant="error" class="mb-4">
                    <Info aria-hidden="true" />
                    <AlertDescription>
                        {errorMessage}
                    </AlertDescription>
                </Alert>
            {/if}

            <form
                id="edit-sidecar-form"
                method="POST"
                onsubmit={submit}
                class="space-y-4"
                aria-busy={updateMutation.isPending}
            >
                <Field>
                    <Label for="edit-sidecar-url" required>
                        Sidecar URL
                    </Label>
                    <Input
                        id="edit-sidecar-url"
                        type="url"
                        inputmode="url"
                        bind:value={sidecarUrl}
                        placeholder="https://sidecar.example.com"
                        required
                        maxlength={500}
                        autocomplete="off"
                        disabled={updateMutation.isPending}
                    />
                </Field>
                <Field>
                    <Label
                        for="edit-sidecar-token"
                        required={tokenRequired}
                    >
                        Sidecar token
                    </Label>
                    <Input
                        id="edit-sidecar-token"
                        type="password"
                        bind:value={sidecarToken}
                        placeholder={tokenRequired
                            ? "Enter the sidecar token"
                            : "Leave blank to keep current token"}
                        required={tokenRequired}
                        maxlength={500}
                        autocomplete="new-password"
                        disabled={updateMutation.isPending}
                        aria-describedby="edit-sidecar-token-hint"
                    />
                    <FieldDescription id="edit-sidecar-token-hint">
                        {tokenRequired
                            ? "Re-enter the token when changing the sidecar URL."
                            : "Leave blank to keep the saved token."}
                        Never shown again after saving.
                    </FieldDescription>
                </Field>
            </form>
        </DialogPanel>

        <DialogFooter>
            <Button
                variant="outline"
                disabled={updateMutation.isPending}
                onclick={() => void dialog.set(null)}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="edit-sidecar-form"
                loading={updateMutation.isPending}
                disabled={!canSubmit}
            >
                Save connection
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
