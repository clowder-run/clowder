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
    import {
        ToggleGroup,
        ToggleGroupItem,
    } from "$lib/components/ui/toggle-group";
    import { orpc, queryClient } from "$lib/api/orpc";
    import serviceAccount from "@clowder/kubernetes/service-account.yaml?raw";
    import {
        isLoopbackServer,
        kubernetesConnectPlan,
        parseConnectOutput,
        type ClusterAccess,
    } from "$lib/kubernetes-connect";
    import { createMutation } from "@tanstack/svelte-query";
    import { watch } from "runed";
    import ConnectionField from "./connection-field.svelte";
    import CopyServiceAccountButton from "./copy-service-account-button.svelte";
    import NamespacesInput from "./namespaces-input.svelte";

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

    let access = $state<ClusterAccess>("limited");

    let namespacesText = $state("");

    // Limited by default: no cluster-wide command or YAML unless the user opts in.
    const plan = $derived(
        kubernetesConnectPlan(serviceAccount, access, namespacesText),
    );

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
            ? `Filled in ${new Intl.ListFormat("en").format(filled)}.${
                  isLoopbackServer(values.server ?? "")
                      ? " Change 127.0.0.1 or localhost in the API server URL to the server's address on the network."
                      : ""
              }`
            : "Found no server=, ca= or token= line to fill in. Paste the command's whole output.";
    }

    // The command also takes away namespaces no longer listed, so a token needs it run again.
    watch(
        () => namespacesText,
        () => {
            if (!token) return;
            token = "";
            pasted =
                "The namespaces changed. Run the command again and paste its output.";
        },
        { lazy: true },
    );

    watch(
        () => access,
        () => {
            if (!token) return;
            token = "";
            pasted =
                "Access changed. Run the command again and paste its output.";
        },
        { lazy: true },
    );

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
            plan !== null &&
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

        if (!canSubmit || !plan) return;

        createMutationState.mutate({
            name: name.trim(),
            server: server.trim(),
            token: token.trim(),
            certificate: certificate.trim() || undefined,
            namespaces: plan.namespaces,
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
        <span
            id="kubernetes-cluster-access-label"
            class="inline-flex items-center text-base/4.5 font-medium text-foreground sm:text-sm/4"
        >
            Access
        </span>
        <ToggleGroup
            variant="outline"
            size="sm"
            aria-labelledby="kubernetes-cluster-access-label"
            disabled={createMutationState.isPending}
            value={[access]}
            onValueChange={(next) => {
                if (next[0] === "limited" || next[0] === "all")
                    access = next[0];
            }}
        >
            <ToggleGroupItem value="limited">
                Specific namespaces
            </ToggleGroupItem>
            <ToggleGroupItem value="all">
                Every namespace
            </ToggleGroupItem>
        </ToggleGroup>
    </Field>
    {#if access === "limited"}
        <NamespacesInput
            bind:value={namespacesText}
            required
            disabled={createMutationState.isPending}
            hint="Namespaces Clowder may use, separated by commas. The setup command appears once at least one is listed and creates missing ones without changing existing ones."
        />
    {:else}
        <Alert variant="warning">
            <AlertDescription>
                Grants a cluster-wide role that can create namespaces
                and manage workloads, Secrets and pod exec in every
                namespace. The cluster can't be limited afterwards
                without reconnecting.
            </AlertDescription>
        </Alert>
    {/if}
    {#if plan}
        <!-- Stretched, so the command field takes the full width. -->
        <Field class="items-stretch">
            <ConnectionField
                label="Run this where kubectl reaches the cluster"
                value={plan.command}
            />
            <FieldDescription>
                In bash, zsh or sh, it
                {#if access === "all"}
                    applies Clowder's ServiceAccount and prints what
                    to paste below. Its role covers what Clowder
                    deploys into its project namespaces, but can't
                    delete them: remove a deleted project's namespace
                    with kubectl.
                {:else}
                    creates any listed namespace that doesn't exist
                    yet, applies Clowder's ServiceAccount, takes away
                    any other namespaces it gave Clowder before, and
                    prints what to paste below.
                {/if}
            </FieldDescription>
            <div>
                <CopyServiceAccountButton yaml={plan.yaml} />
            </div>
        </Field>
    {/if}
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
