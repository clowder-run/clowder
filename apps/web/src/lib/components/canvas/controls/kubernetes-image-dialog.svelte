<!-- Asks what a Docker image needs on Kubernetes, then creates its manifests. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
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
    import { createMutation } from "@tanstack/svelte-query";
    import { imageManifests, imageObjectName } from "./docker-image";

    let {
        projectId,
        image,
        oncreated,
        onclose,
    }: {
        projectId: string;
        image: string;
        oncreated: (resourceId: string) => void;
        onclose: () => void;
    } = $props();

    // Seeded once from the image; the user can rename it.
    // svelte-ignore state_referenced_locally
    let name = $state(imageObjectName(image));

    let port = $state("");

    let hostname = $state("");

    let gateway = $state("");

    let gatewayNamespace = $state("");

    const portNumber = $derived(port.trim() ? Number(port) : null);

    const validPort = $derived(
        portNumber === null ||
            (Number.isInteger(portNumber) &&
                portNumber >= 1 &&
                portNumber <= 65_535),
    );

    // A hostname needs a Service to route to and a Gateway to attach to.
    const routed = $derived(Boolean(hostname.trim()));

    const createState = createMutation(() =>
        orpc.resources.createResource.mutationOptions({
            onSuccess: (resource) => {
                if (resource) oncreated(resource.id);
            },
        }),
    );

    const canSubmit = $derived(
        /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/u.test(name) &&
            validPort &&
            (!routed ||
                (portNumber !== null &&
                    Boolean(gateway.trim()) &&
                    Boolean(gatewayNamespace.trim()))) &&
            !createState.isPending,
    );

    function create(event: SubmitEvent) {
        event.preventDefault();

        if (!canSubmit) return;

        createState.mutate({
            projectId,
            name,
            type: "manifests",
            logoImage: image,
            manifests: imageManifests(
                image,
                name,
                portNumber,
                routed
                    ? {
                          hostname: hostname.trim(),
                          gateway: gateway.trim(),
                          gatewayNamespace: gatewayNamespace.trim(),
                      }
                    : null,
            ),
        });
    }
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open && !createState.isPending) onclose();
        }
    }
>
    <DialogContent>
        <DialogHeader>
            <DialogTitle>Run {image}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            {#if createState.isError}
                <Alert variant="error" class="mb-4">
                    <AlertDescription>
                        {createState.error.message ||
                            "Unable to create the resource."}
                    </AlertDescription>
                </Alert>
            {/if}
            <form
                id="kubernetes-image-form"
                class="space-y-4"
                onsubmit={create}
            >
                <Field>
                    <Label for="kubernetes-image-name" required>
                        Name
                    </Label>
                    <Input
                        id="kubernetes-image-name"
                        bind:value={name}
                        required
                        maxlength={63}
                        autocomplete="off"
                        aria-describedby="kubernetes-image-name-hint"
                    />
                    <FieldDescription id="kubernetes-image-name-hint">
                        Names the Deployment and its Service:
                        lowercase letters, digits and dashes.
                    </FieldDescription>
                </Field>
                <Field>
                    <Label for="kubernetes-image-port">Port</Label>
                    <Input
                        id="kubernetes-image-port"
                        bind:value={port}
                        inputmode="numeric"
                        placeholder="8080"
                        aria-invalid={!validPort}
                        aria-describedby="kubernetes-image-port-hint"
                    />
                    <FieldDescription id="kubernetes-image-port-hint">
                        Where the container listens. Adds a Service
                        other workloads can reach it through.
                    </FieldDescription>
                </Field>
                <Field>
                    <Label for="kubernetes-image-hostname">
                        Domain
                    </Label>
                    <Input
                        id="kubernetes-image-hostname"
                        bind:value={hostname}
                        placeholder="app.example.com"
                        autocomplete="off"
                        disabled={portNumber === null}
                        aria-describedby="kubernetes-image-hostname-hint"
                    />
                    <FieldDescription
                        id="kubernetes-image-hostname-hint"
                    >
                        Adds an HTTPRoute. Point the domain's DNS at
                        your Gateway's load balancer.
                    </FieldDescription>
                </Field>
                {#if routed}
                    <div class="grid gap-4 sm:grid-cols-2">
                        <Field>
                            <Label
                                for="kubernetes-image-gateway"
                                required
                            >
                                Gateway
                            </Label>
                            <Input
                                id="kubernetes-image-gateway"
                                bind:value={gateway}
                                placeholder="public"
                                required
                                autocomplete="off"
                            />
                        </Field>
                        <Field>
                            <Label
                                for="kubernetes-image-gateway-namespace"
                                required
                            >
                                Gateway namespace
                            </Label>
                            <Input
                                id="kubernetes-image-gateway-namespace"
                                bind:value={gatewayNamespace}
                                placeholder="gateway-system"
                                required
                                autocomplete="off"
                            />
                        </Field>
                    </div>
                {/if}
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                onclick={onclose}
                disabled={createState.isPending}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="kubernetes-image-form"
                loading={createState.isPending}
                disabled={!canSubmit}
            >
                Create
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
