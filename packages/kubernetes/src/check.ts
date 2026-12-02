import * as v from "valibot";
import type { KubernetesDistribution } from "@clowder/db/schema/index";
import { KubernetesApiError, type KubernetesClient } from "./client";

// The kinds `service-account.yaml` lets Clowder deploy, by API group.
const MANAGED_KINDS = [
    { group: "", resource: "services" },
    { group: "", resource: "configmaps" },
    { group: "", resource: "secrets" },
    { group: "", resource: "persistentvolumeclaims" },
    { group: "", resource: "serviceaccounts" },
    { group: "apps", resource: "deployments" },
    { group: "apps", resource: "statefulsets" },
    { group: "apps", resource: "daemonsets" },
    { group: "batch", resource: "jobs" },
    { group: "batch", resource: "cronjobs" },
    { group: "networking.k8s.io", resource: "ingresses" },
    { group: "networking.k8s.io", resource: "networkpolicies" },
    { group: "gateway.networking.k8s.io", resource: "httproutes" },
    { group: "autoscaling", resource: "horizontalpodautoscalers" },
    { group: "policy", resource: "poddisruptionbudgets" },
];

// A deploy reads (ownership, rollouts, deletes), lists (pruning), applies and deletes each kind.
const DEPLOY_VERBS = ["get", "list", "patch", "delete"];

// What Clowder needs to deploy, as checked when a cluster is added.
const REQUIRED_ACCESS: { verb: string; group: string; resource: string; subresource?: string }[] = [
    { verb: "create", group: "", resource: "namespaces" },
    { verb: "patch", group: "", resource: "namespaces" },
    { verb: "list", group: "", resource: "pods" },
    { verb: "get", group: "", resource: "pods", subresource: "log" },
    ...MANAGED_KINDS.flatMap((kind) => DEPLOY_VERBS.map((verb) => ({ verb, ...kind }))),
];

const versionSchema = v.object({ gitVersion: v.string() });

const reviewSchema = v.object({ status: v.object({ allowed: v.boolean() }) });

/**
 * The distribution, from the version the API server reports: `v1.31.2+k3s1`, `v1.31.4+rke2r1`,
 * `v1.30.5-gke.1014001`, `v1.30.4-eks-a737599`. AKS and most others report a plain version.
 */
export function kubernetesDistribution(gitVersion: string): KubernetesDistribution {
    if (/\+k3s\d/u.test(gitVersion)) return "k3s";

    if (/\+rke2r\d/u.test(gitVersion)) return "rke2";

    if (/-gke\./u.test(gitVersion)) return "gke";

    if (/-eks-/u.test(gitVersion)) return "eks";

    return "kubernetes";
}

export type ClusterCheck = {
    /** Kubernetes version, e.g. `v1.33.1+k3s1`. */
    version: string;
    distribution: KubernetesDistribution;
    /** Permissions the token lacks, e.g. `patch apps/deployments`; empty when it can deploy. */
    missing: string[];
    /** Whether the Gateway API is installed, which `HTTPRoute`s need. */
    gatewayApi: boolean;
};

/** Checks that the API server answers and that the token can do what Clowder needs. */
export async function checkCluster(
    client: KubernetesClient,
    signal?: AbortSignal,
): Promise<ClusterCheck> {
    const { gitVersion } = await client.json(versionSchema, "GET", "/version", { signal });

    const allowed = await Promise.all(
        REQUIRED_ACCESS.map(async (access) => {
            const { status } = await client.json(
                reviewSchema,
                "POST",
                "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
                {
                    contentType: "application/json",
                    body: JSON.stringify({
                        apiVersion: "authorization.k8s.io/v1",
                        kind: "SelfSubjectAccessReview",
                        spec: { resourceAttributes: access },
                    }),
                    signal,
                },
            );

            return status.allowed;
        }),
    );

    const missing = REQUIRED_ACCESS.flatMap((access, index) =>
        allowed[index]
            ? []
            : [
                  `${access.verb} ${access.group ? `${access.group}/` : ""}${access.resource}${access.subresource ? `/${access.subresource}` : ""}`,
              ],
    );

    let gatewayApi = true;

    try {
        await client.send("GET", "/apis/gateway.networking.k8s.io/v1", { signal });
    } catch (error) {
        if (!(error instanceof KubernetesApiError && error.status === 404)) throw error;
        gatewayApi = false;
    }

    return {
        version: gitVersion,
        distribution: kubernetesDistribution(gitVersion),
        missing,
        gatewayApi,
    };
}
