<script lang="ts">
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import { Textarea } from "$lib/components/ui/textarea";
    import { toastManager } from "$lib/components/ui/toast";
    import { orpc, queryClient } from "$lib/api/orpc";
    import serviceAccount from "@clowder/kubernetes/service-account.yaml?raw";
    import {
        connectCommand,
        isLoopbackServer,
        parseConnectOutput,
    } from "$lib/kubernetes-connect";
    import { createMutation } from "@tanstack/svelte-query";
    import ConnectionField from "./connection-field.svelte";
    import CopyServiceAccountButton from "./copy-service-account-button.svelte";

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

    const command = connectCommand(serviceAccount);

    // What the last paste filled in, said under the box it went into.
    let pasted = $state<string | undefined>();

    // Only a paste fills the fields, so it never undoes an edit made after it. The output isn't
    // kept in the box: it holds the token, which the Token field masks.
    function paste(event: ClipboardEvent) {
        event.preventDefault();

        const values = parseConnectOutput(
            event.clipboardData?.getData("text") ?? "",
        );

        if (values.server) server = values.server;

        if (values.certificate !== undefined)
            certificate = values.certificate;

        if (values.token) token = values.token;

        const filled = Object.entries({
            "the API server": values.server,
            "its CA": values.certificate,
            "the token": values.token,
        }).flatMap(([label, value]) => (value ? [label] : []));

        pasted = filled.length
            ? `Filled in ${new Intl.ListFormat("en").format(filled)}.`
            : "Found no server=, ca= or token= line to fill in. Paste the command's whole output.";
    }

    const createMutationState = createMutation(() =>
        orpc.cluster.createKubernetesCluster.mutationOptions({
            onSuccess: async (cluster) => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.cluster.listClusters.queryKey(),
                });

                if (
                    !cluster.capabilities.gateways &&
                    !cluster.capabilities.ingress
                )
                    toastManager.add({
                        type: "warning",
                        title: `Connected ${cluster.name}`,
                        description:
                            "Domains are off: it has no Gateway API or Ingress controller, or the token can't list them. Its page says what it needs.",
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
    <!-- Stretched, so the command field takes the full width. -->
    <Field class="items-stretch">
        <ConnectionField
            label="Run this where kubectl reaches the cluster"
            value={command}
        />
        <FieldDescription>
            In bash, zsh or sh, it applies Clowder's ServiceAccount
            and prints what to paste below. Its role covers what
            Clowder deploys into its project namespaces, but can't
            delete them: remove a deleted project's namespace with
            kubectl.
        </FieldDescription>
        <div>
            <CopyServiceAccountButton />
        </div>
    </Field>
    <Field>
        <Label for="kubernetes-cluster-output">Its output</Label>
        <Textarea
            id="kubernetes-cluster-output"
            placeholder="Paste server=…, ca=… and token=… here"
            rows={2}
            class="font-mono text-xs"
            autocomplete="off"
            spellcheck={false}
            disabled={createMutationState.isPending}
            onpaste={paste}
            aria-describedby="kubernetes-cluster-output-hint"
        />
        <FieldDescription
            id="kubernetes-cluster-output-hint"
            aria-live="polite"
        >
            {pasted ??
                "Fills in the API server, its CA and the token."}
        </FieldDescription>
    </Field>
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
            {#if isLoopbackServer(server)}
                That's the address on the machine kubectl ran on. Use
                one Clowder's worker can reach, like the node's IP.
            {:else}
                Clowder's worker must be able to reach it.
            {/if}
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
