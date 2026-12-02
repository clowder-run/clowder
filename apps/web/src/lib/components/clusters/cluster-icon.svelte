<script lang="ts" module>
    import type { KubernetesDistribution } from "@clowder/db/schema/index";

    // Simple Icons marks in their brand colours; Uncloud's from its website. RKE2 shows Rancher's.
    const distributionIcons: Record<KubernetesDistribution, string> =
        {
            k3s: "/icons/k3s.svg",
            rke2: "/icons/rancher.svg",
            gke: "/icons/google-cloud.svg",
            eks: "/icons/amazon-eks.svg",
            kubernetes: "/icons/kubernetes.svg",
        };

    const distributionNames: Record<KubernetesDistribution, string> =
        {
            k3s: "k3s",
            rke2: "RKE2",
            gke: "Google Kubernetes Engine",
            eks: "Amazon EKS",
            kubernetes: "Kubernetes",
        };

    /** What a cluster runs, as people name it: Uncloud, k3s, Amazon EKS, ... */
    export function clusterKindName(
        kind: string,
        distribution: KubernetesDistribution | null,
    ) {
        return kind === "kubernetes"
            ? distributionNames[distribution ?? "kubernetes"]
            : "Uncloud";
    }
</script>

<script lang="ts">
    import { cn } from "$lib/utils";

    let {
        kind,
        distribution,
        class: className = "size-8",
    }: {
        kind: string;
        /** Null until a Kubernetes cluster's first check, and for Uncloud. */
        distribution: KubernetesDistribution | null;
        class?: string;
    } = $props();

    const src = $derived(
        kind === "kubernetes"
            ? distributionIcons[distribution ?? "kubernetes"]
            : "/icons/uncloud.svg",
    );
</script>

<img
    {src}
    alt={clusterKindName(kind, distribution)}
    title={clusterKindName(kind, distribution)}
    class={cn("shrink-0 object-contain", className)}
/>
