<script lang="ts" module>
    import type {
        KubernetesCapability,
        KubernetesDistribution,
    } from "@clowder/db/schema/index";

    // Logs and metrics wait for the components stack, which has nothing to install yet.
    export const listedCapabilities = [
        "exec",
        "volumes",
        "gateways",
    ] satisfies KubernetesCapability[];

    const features: Record<
        (typeof listedCapabilities)[number],
        { name: string; needs: string }
    > = {
        exec: {
            name: "Terminal",
            needs: "Needs permission to exec into pods.",
        },
        volumes: {
            name: "Volumes",
            needs: "Needs a default StorageClass.",
        },
        gateways: {
            name: "Domains",
            needs: "Needs the Gateway API.",
        },
    };

    function hint(
        capability: KubernetesCapability,
        distribution: KubernetesDistribution | null,
    ) {
        if (capability === "volumes")
            return distribution === "k3s"
                ? "k3s ships local-path unless it was started with --disable=local-storage."
                : "Mark one with the storageclass.kubernetes.io/is-default-class annotation.";

        if (capability !== "gateways") return null;

        switch (distribution) {
            case "k3s":
                return "Turn on the Gateway API provider in k3s's bundled Traefik.";
            case "gke":
                return "Enable the Gateway API on the GKE cluster.";
            case "eks":
                return "Install the AWS Load Balancer Controller with Gateway API support.";
            default:
                return "Install the Gateway API and a controller such as Envoy Gateway or Traefik.";
        }
    }
</script>

<script lang="ts">
    import {
        Alert,
        AlertDescription,
        AlertTitle,
    } from "$lib/components/ui/alert";
    import Info from "phosphor-svelte/lib/InfoIcon";
    import ConnectionField from "./connection-field.svelte";
    import CopyServiceAccountButton from "./copy-service-account-button.svelte";

    let {
        capabilities,
        missingOptional,
        distribution,
    }: {
        capabilities: Record<KubernetesCapability, boolean>;
        /** Optional permissions the token lacks, e.g. `create pods/exec`. */
        missingOptional: string[];
        distribution: KubernetesDistribution | null;
    } = $props();

    const missing = $derived(
        listedCapabilities.filter(
            (capability) => !capabilities[capability],
        ),
    );
</script>

{#if missing.length > 0}
    <Alert variant="info">
        <Info aria-hidden="true" />
        <AlertTitle>Some features are off on this cluster</AlertTitle>
        <AlertDescription>
            <ul class="mt-2 space-y-1 text-sm text-muted-foreground">
                {#each missing as capability (capability)}
                    <li>
                        <span class="font-medium text-foreground">
                            {features[capability].name}:
                        </span>
                        {features[capability].needs}
                        {hint(capability, distribution)}
                    </li>
                {/each}
            </ul>
            {#if missingOptional.length > 0}
                <div class="mt-3 w-full space-y-3">
                    <p class="text-sm text-muted-foreground">
                        The token can't {missingOptional.join(", ")}.
                        Re-apply clowder.yaml to grant it, then reload
                        this page.
                    </p>
                    <CopyServiceAccountButton />
                    <ConnectionField
                        label="Apply it"
                        value="kubectl apply -f clowder.yaml"
                    />
                </div>
            {/if}
        </AlertDescription>
    </Alert>
{/if}
