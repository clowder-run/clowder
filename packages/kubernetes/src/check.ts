import * as v from "valibot";
import type { KubernetesCapability, KubernetesDistribution } from "@clowder/db/schema/index";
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

type Access = {
    verb: string;
    group: string;
    resource: string;
    subresource?: string;
    /** For a grant that only a Role in that namespace gives. */
    namespace?: string;
};

// What Clowder needs to deploy, as checked when a cluster is added. Never add to it: tokens from
// an older `service-account.yaml` would stop passing. New permissions go in `OPTIONAL_ACCESS`.
const REQUIRED_ACCESS: Access[] = [
    { verb: "create", group: "", resource: "namespaces" },
    { verb: "patch", group: "", resource: "namespaces" },
    { verb: "list", group: "", resource: "pods" },
    { verb: "get", group: "", resource: "pods", subresource: "log" },
    ...MANAGED_KINDS.flatMap((kind) => DEPLOY_VERBS.map((verb) => ({ verb, ...kind }))),
];

// What each optional feature needs on top of `REQUIRED_ACCESS`; a token without it only loses that feature.
const OPTIONAL_ACCESS: Record<KubernetesCapability, Access[]> = {
    exec: [{ verb: "create", group: "", resource: "pods", subresource: "exec" }],
    volumes: [{ verb: "list", group: "storage.k8s.io", resource: "storageclasses" }],
    // Detected only for now; the features that use them add their permissions here.
    gateways: [],
    observability: [],
};

// What each optional feature needs installed on the cluster, besides permissions.
const PREREQUISITES: Record<KubernetesCapability, string | null> = {
    exec: null,
    volumes: "a default StorageClass",
    gateways: "the Gateway API",
    observability: "Clowder's components in clowder-system",
};

// The components stack's log and metrics collector.
const ALLOY_DAEMONSET = "/apis/apps/v1/namespaces/clowder-system/daemonsets/alloy";

const versionSchema = v.object({ gitVersion: v.string() });

const reviewSchema = v.object({ status: v.object({ allowed: v.boolean() }) });

const storageClassesSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({
                annotations: v.optional(v.record(v.string(), v.string())),
            }),
        }),
    ),
});

/** `patch apps/deployments`, `create pods/exec`. */
function accessName(access: Access) {
    return `${access.verb} ${access.group ? `${access.group}/` : ""}${access.resource}${access.subresource ? `/${access.subresource}` : ""}`;
}

/** Why a feature that needs `capability` is off, for errors and the cluster page. */
export function missingCapabilityMessage(capability: KubernetesCapability) {
    const prerequisite = PREREQUISITES[capability];
    const permissions = OPTIONAL_ACCESS[capability].map(accessName);

    const needs = [
        ...(prerequisite ? [prerequisite] : []),
        ...(permissions.length ? [`permission to ${permissions.join(", ")}`] : []),
    ].join(" and ");

    // Capabilities are checked again whenever the cluster's page loads.
    return permissions.length
        ? `This needs ${needs}. Re-apply clowder.yaml to grant it, then reload the cluster's page.`
        : `This needs ${needs}.`;
}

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
    /** Optional features the cluster supports; `gateways` is whether the Gateway API is installed. */
    capabilities: Record<KubernetesCapability, boolean>;
    /** Optional permissions the token lacks, which re-applying `service-account.yaml` grants. */
    missingOptional: string[];
};

/** False when the API server answers 404: it isn't installed. */
async function exists(client: KubernetesClient, path: string, signal?: AbortSignal) {
    try {
        await client.send("GET", path, { signal });

        return true;
    } catch (error) {
        if (error instanceof KubernetesApiError && error.status === 404) return false;

        throw error;
    }
}

/** An optional feature's probe; a failure turns off that feature, never the whole check. */
async function probe(
    capability: KubernetesCapability,
    run: () => Promise<boolean>,
    signal?: AbortSignal,
) {
    try {
        return await run();
    } catch (error) {
        if (signal?.aborted) throw error;

        console.warn(`Checking the Kubernetes ${capability} capability failed:`, error);

        return false;
    }
}

async function hasDefaultStorageClass(client: KubernetesClient, signal?: AbortSignal) {
    const { items } = await client.json(
        storageClassesSchema,
        "GET",
        "/apis/storage.k8s.io/v1/storageclasses",
        { signal },
    );

    // The admission plugin still honours the beta annotation older clusters carry.
    return items.some(
        ({ metadata }) =>
            metadata.annotations?.["storageclass.kubernetes.io/is-default-class"] === "true" ||
            metadata.annotations?.["storageclass.beta.kubernetes.io/is-default-class"] === "true",
    );
}

/** Checks that the API server answers and that the token can do what Clowder needs. */
export async function checkCluster(
    client: KubernetesClient,
    signal?: AbortSignal,
): Promise<ClusterCheck> {
    const { gitVersion } = await client.json(versionSchema, "GET", "/version", { signal });

    const allowed = (access: Access) =>
        client
            .json(reviewSchema, "POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", {
                contentType: "application/json",
                body: JSON.stringify({
                    apiVersion: "authorization.k8s.io/v1",
                    kind: "SelfSubjectAccessReview",
                    spec: { resourceAttributes: access },
                }),
                signal,
            })
            .then(({ status }) => status.allowed);

    const lacking = async (accesses: Access[]) => {
        const results = await Promise.all(accesses.map(allowed));

        return accesses.flatMap((access, index) => (results[index] ? [] : [accessName(access)]));
    };

    const [missing, exec, volumes, gateways, observability] = await Promise.all([
        lacking(REQUIRED_ACCESS),
        lacking(OPTIONAL_ACCESS.exec),
        lacking(OPTIONAL_ACCESS.volumes),
        lacking(OPTIONAL_ACCESS.gateways),
        lacking(OPTIONAL_ACCESS.observability),
    ]);

    const capabilities = {
        exec: exec.length === 0,
        // Listing StorageClasses is itself optional, so an older token isn't asked to.
        volumes:
            volumes.length === 0 &&
            (await probe("volumes", () => hasDefaultStorageClass(client, signal), signal)),
        gateways:
            gateways.length === 0 &&
            (await probe(
                "gateways",
                () => exists(client, "/apis/gateway.networking.k8s.io/v1", signal),
                signal,
            )),
        observability:
            observability.length === 0 &&
            (await probe("observability", () => exists(client, ALLOY_DAEMONSET, signal), signal)),
    };

    return {
        version: gitVersion,
        distribution: kubernetesDistribution(gitVersion),
        missing,
        capabilities,
        missingOptional: [...exec, ...volumes, ...gateways, ...observability],
    };
}
