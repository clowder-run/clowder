<script lang="ts" module>
    import type {
        KubernetesCapability,
        KubernetesDistribution,
    } from "@clowder/db/schema/index";

    /**
     * The optional features Clowder offers on Kubernetes so far; the cluster page lists the ones
     * that are off. Add a feature here when it ships.
     */
    const monitoringHints: Record<KubernetesDistribution, string> = {
        gke: "GKE Autopilot doesn't allow the host paths Alloy reads; use a Standard cluster.",
        eks: "EKS Fargate doesn't run DaemonSets; use nodes of a node group.",
        k3s: "",
        rke2: "",
        kubernetes: "",
    };

    // Clowder installs no Gateway or Ingress controller; these say where each distribution gets one.
    const domainHints: Record<KubernetesDistribution, string> = {
        k3s: "k3s ships Traefik unless it was started with --disable=traefik.",
        gke: "Enable the Gateway API on the cluster.",
        eks: "Install the AWS Load Balancer Controller.",
        rke2: "Install the Gateway API plus Envoy Gateway or Traefik, or an Ingress controller.",
        kubernetes:
            "Install the Gateway API plus Envoy Gateway or Traefik, or an Ingress controller.",
    };

    const kubernetesFeatures: {
        /** The feature is on when the cluster has any of these. */
        capabilities: KubernetesCapability[];
        name: string;
        needs: string;
        hint: (distribution: KubernetesDistribution | null) => string;
    }[] = [
        {
            capabilities: ["exec"],
            name: "Terminal and database tables",
            needs: "Needs get and create on pods/exec.",
            // The permissions are the whole story; the alert says how to grant them.
            hint: () => "",
        },
        {
            capabilities: ["volumes"],
            name: "Volumes",
            needs: "Needs a default StorageClass.",
            hint: (distribution) =>
                distribution === "k3s"
                    ? "k3s ships local-path unless it was started with --disable=local-storage."
                    : "Mark one with the storageclass.kubernetes.io/is-default-class annotation.",
        },
        {
            capabilities: ["gateways", "ingress"],
            name: "Domains",
            needs: "Needs the Gateway API with a controller and get and list on gateways, or an Ingress controller and list on ingressclasses.",
            hint: (distribution) =>
                domainHints[distribution ?? "kubernetes"],
        },
        {
            capabilities: ["workloads"],
            name: "Importing workloads",
            needs: "Needs get and list on pods, Services, Deployments, StatefulSets, DaemonSets, CronJobs and Ingresses in every namespace.",
            hint: () => "",
        },
        {
            capabilities: ["observability"],
            name: "Metrics and stored logs",
            needs: "Needs Clowder's monitoring components, from Install monitoring, and services/proxy in clowder-system.",
            // GKE Autopilot and EKS Fargate run no Alloy pods, so nothing is collected there.
            hint: (distribution) =>
                distribution ? monitoringHints[distribution] : "",
        },
    ];

    /** The features a cluster has none of the needed capabilities for. */
    export function missingFeatures(
        capabilities: Record<KubernetesCapability, boolean>,
    ) {
        return kubernetesFeatures.filter(
            (feature) =>
                !feature.capabilities.some(
                    (entry) => capabilities[entry],
                ),
        );
    }
</script>

<script lang="ts">
    import {
        Alert,
        AlertDescription,
        AlertTitle,
    } from "$lib/components/ui/alert";
    import clusterReads from "@clowder/kubernetes/cluster-reads.yaml?raw";
    import clusterWorkloads from "@clowder/kubernetes/cluster-workloads.yaml?raw";
    import serviceAccount from "@clowder/kubernetes/service-account.yaml?raw";
    import { limitServiceAccount } from "$lib/kubernetes-connect";
    import Info from "$lib/lunicons/InfoIcon.svelte";
    import ConnectionField from "./connection-field.svelte";
    import CopyServiceAccountButton from "./copy-service-account-button.svelte";

    let {
        capabilities,
        missingOptional,
        distribution,
        namespaces,
    }: {
        capabilities: Record<KubernetesCapability, boolean>;
        /** Optional permissions the token lacks, e.g. `create pods/exec`. */
        missingOptional: string[];
        distribution: KubernetesDistribution | null;
        /** The only namespaces the token reaches, or null. */
        namespaces: string[] | null;
    } = $props();

    // What belongs to no namespace, which the RoleBindings of a limited token can't grant.
    const missingReads = $derived(
        namespaces
            ? missingOptional.filter((access) =>
                  /storageclasses|gateways|ingressclasses/u.test(
                      access,
                  ),
              )
            : [],
    );

    // Reading workloads in every namespace, which a limited token gets from its own ClusterRole.
    const missingWorkloads = $derived(
        namespaces
            ? missingOptional.filter((access) =>
                  /^(?:get|list) (?:pods|services|apps\/(?:deployments|statefulsets|daemonsets)|batch\/cronjobs|networking\.k8s\.io\/ingresses)$/u.test(
                      access,
                  ),
              )
            : [],
    );

    const missingRole = $derived(
        missingOptional.filter(
            (access) =>
                !missingReads.includes(access) &&
                !missingWorkloads.includes(access),
        ),
    );

    const missing = $derived(missingFeatures(capabilities));
</script>

{#if missing.length > 0}
    <Alert variant="info">
        <Info aria-hidden="true" />
        <AlertTitle>Some features are off on this cluster</AlertTitle>
        <AlertDescription>
            <ul class="mt-2 space-y-1 text-sm text-muted-foreground">
                {#each missing as feature (feature.name)}
                    <li>
                        <span class="font-medium text-foreground">
                            {feature.name}:
                        </span>
                        {feature.needs}
                        {feature.hint(distribution)}
                    </li>
                {/each}
            </ul>
            {#if missingReads.length > 0}
                <div class="mt-3 w-full space-y-3">
                    <p class="text-sm text-muted-foreground">
                        Volumes and domains need to read
                        StorageClasses and IngressClasses, which
                        belong to no namespace, and Gateways in every
                        namespace. This allows only that and listing
                        the nodes this page shows; reload it after
                        running this.
                    </p>
                    <ConnectionField
                        label="Allow reading them"
                        value={`kubectl apply -f - <<'CLOWDER_YAML'\n${clusterReads}CLOWDER_YAML`}
                    />
                </div>
            {/if}
            {#if missingWorkloads.length > 0}
                <div class="mt-3 w-full space-y-3">
                    <p class="text-sm text-muted-foreground">
                        Importing workloads reads them in every
                        namespace, with their pods, Services and
                        Ingresses. This command grants that and
                        nothing else. Reload this page after running
                        it.
                    </p>
                    <ConnectionField
                        label="Allow reading workloads"
                        value={`kubectl apply -f - <<'CLOWDER_YAML'\n${clusterWorkloads}CLOWDER_YAML`}
                    />
                </div>
            {/if}
            {#if missingRole.length > 0}
                <div class="mt-3 w-full space-y-3">
                    <p class="text-sm text-muted-foreground">
                        The token can't {missingRole.join(", ")}.
                        Re-apply clowder.yaml to grant it, then reload
                        this page.
                    </p>
                    <CopyServiceAccountButton
                        yaml={namespaces
                            ? limitServiceAccount(
                                  serviceAccount,
                                  namespaces,
                              )
                            : serviceAccount}
                    />
                    <ConnectionField
                        label="Apply it"
                        value="kubectl apply -f clowder.yaml"
                    />
                </div>
            {/if}
        </AlertDescription>
    </Alert>
{/if}
