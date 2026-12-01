<script lang="ts">
    import serviceAccount from "@clowder/kubernetes/service-account.yaml?raw";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import { Textarea } from "$lib/components/ui/textarea";
    import { toastManager } from "$lib/components/ui/toast";
    import { orpc, queryClient } from "$lib/api/orpc";
    import { createMutation } from "@tanstack/svelte-query";
    import Check from "phosphor-svelte/lib/CheckIcon";
    import Copy from "phosphor-svelte/lib/CopyIcon";
    import ConnectionField from "./connection-field.svelte";

    // The submit button lives with the caller and targets this form through `formId`.
    let {
        formId,
        pending = $bindable(false),
        canSubmit = $bindable(false),
        oncreated,
    }: {
        formId: string;
        pending?: boolean;
        canSubmit?: boolean;
        oncreated: (clusterId: string) => void;
    } = $props();

    let name = $state("");

    let server = $state("");

    let certificate = $state("");

    let token = $state("");

    let copied = $state(false);

    const createMutationState = createMutation(() =>
        orpc.cluster.createKubernetesCluster.mutationOptions({
            onSuccess: async (cluster) => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.cluster.listClusters.queryKey(),
                });

                if (!cluster.gatewayApi)
                    toastManager.add({
                        type: "warning",
                        title: `Connected ${cluster.name}`,
                        description:
                            "It has no Gateway API, so HTTPRoutes won't deploy until a Gateway controller is installed.",
                    });

                oncreated(cluster.id);
            },
        }),
    );

    $effect(() => {
        pending = createMutationState.isPending;
        canSubmit =
            Boolean(name.trim()) &&
            Boolean(server.trim()) &&
            Boolean(token.trim()) &&
            !createMutationState.isPending;
    });

    const errorMessage = $derived(
        createMutationState.error
            ? createMutationState.error.message ||
                  "Unable to connect the cluster."
            : "",
    );

    async function copyServiceAccount() {
        try {
            await navigator.clipboard.writeText(serviceAccount);
        } catch {
            return;
        }

        copied = true;
        setTimeout(() => (copied = false), 1500);
    }

    function createCluster(event: SubmitEvent) {
        event.preventDefault();

        if (!canSubmit) return;

        createMutationState.mutate({
            name: name.trim(),
            server: server.trim(),
            token: token.trim(),
            certificate: certificate.trim() || undefined,
        });
    }
</script>

{#if errorMessage}
    <Alert variant="error" class="mb-4">
        <AlertDescription>
            {errorMessage}
        </AlertDescription>
    </Alert>
{/if}
<div class="mb-6 space-y-4">
    <Field>
        <Label>ServiceAccount</Label>
        <div>
            <Button
                variant="outline"
                size="sm"
                onclick={copyServiceAccount}
            >
                {#if copied}
                    <Check
                        class="text-success-foreground"
                        aria-hidden="true"
                    />
                {:else}
                    <Copy aria-hidden="true" />
                {/if}
                Copy clowder.yaml
            </Button>
        </div>
        <FieldDescription>
            Save it as clowder.yaml. Its role covers what Clowder
            deploys into its project namespaces.
        </FieldDescription>
    </Field>
    <ConnectionField
        label="Apply it"
        value="kubectl apply -f clowder.yaml"
    />
    <ConnectionField
        label="Read its token"
        value={"kubectl -n clowder-system get secret clowder-token -o jsonpath='{.data.token}' | base64 -d"}
    />
    <ConnectionField
        label="Read the API server's CA"
        value={"kubectl config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d"}
    />
</div>
<form
    id={formId}
    method="POST"
    onsubmit={createCluster}
    class="space-y-4"
    aria-busy={createMutationState.isPending}
>
    <Field>
        <Label for="kubernetes-cluster-name" required>Name</Label>
        <Input
            id="kubernetes-cluster-name"
            bind:value={name}
            placeholder="Production"
            required
            maxlength={100}
            disabled={createMutationState.isPending}
        />
    </Field>
    <Field>
        <Label for="kubernetes-cluster-server" required>
            API server URL
        </Label>
        <Input
            id="kubernetes-cluster-server"
            type="url"
            inputmode="url"
            bind:value={server}
            placeholder="https://203.0.113.10:6443"
            required
            maxlength={500}
            autocomplete="off"
            disabled={createMutationState.isPending}
            aria-describedby="kubernetes-cluster-server-hint"
        />
        <FieldDescription id="kubernetes-cluster-server-hint">
            Clowder's worker must be able to reach it.
        </FieldDescription>
    </Field>
    <Field>
        <Label for="kubernetes-cluster-certificate">
            CA certificate
        </Label>
        <Textarea
            id="kubernetes-cluster-certificate"
            bind:value={certificate}
            placeholder="-----BEGIN CERTIFICATE-----"
            rows={4}
            class="max-h-32 font-mono text-xs"
            disabled={createMutationState.isPending}
            aria-describedby="kubernetes-cluster-certificate-hint"
        />
        <FieldDescription id="kubernetes-cluster-certificate-hint">
            Leave empty when a public CA signed the API server's
            certificate.
        </FieldDescription>
    </Field>
    <Field>
        <Label for="kubernetes-cluster-token" required>Token</Label>
        <Input
            id="kubernetes-cluster-token"
            type="password"
            bind:value={token}
            placeholder="••••••••"
            required
            maxlength={8192}
            autocomplete="new-password"
            disabled={createMutationState.isPending}
            aria-describedby="kubernetes-cluster-token-hint"
        />
        <FieldDescription id="kubernetes-cluster-token-hint">
            Never shown again after the cluster is connected.
        </FieldDescription>
    </Field>
</form>
