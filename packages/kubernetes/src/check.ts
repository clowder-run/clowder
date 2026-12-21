import * as v from "valibot";
import type { KubernetesCapability, KubernetesDistribution } from "@clowder/db/schema/index";
import { storageClasses } from "./claims";
import { KubernetesApiError, type KubernetesClient } from "./client";
import { ingressClasses } from "./ingresses";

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
    name?: string;
    /** For a grant that only a Role in that namespace gives. */
    namespace?: string;
};

// Only for a token that isn't limited to some namespaces.
const CREATE_NAMESPACE_ACCESS: Access[] = [
    { verb: "create", group: "", resource: "namespaces" },
    { verb: "patch", group: "", resource: "namespaces" },
];

// What a limited token may only reach in its namespaces.
const LIMITED_RESOURCES: Omit<Access, "verb">[] = [
    { group: "", resource: "pods" },
    { group: "", resource: "pods", subresource: "log" },
    { group: "", resource: "pods", subresource: "exec" },
    ...MANAGED_KINDS,
];

// What the optional workloads view reads in every namespace (`cluster-workloads.yaml`). A limited
// token may hold these reads cluster-wide and stay limited: they change nothing and reach no
// Secret, ConfigMap, log or shell.
const OBSERVED_RESOURCES: Omit<Access, "verb">[] = [
    { group: "", resource: "pods" },
    { group: "", resource: "services" },
    { group: "apps", resource: "deployments" },
    { group: "apps", resource: "statefulsets" },
    { group: "apps", resource: "daemonsets" },
    { group: "batch", resource: "jobs" },
    { group: "batch", resource: "cronjobs" },
    { group: "networking.k8s.io", resource: "ingresses" },
    { group: "gateway.networking.k8s.io", resource: "httproutes" },
];

const READ_VERBS = ["get", "list", "watch"];

const WRITE_VERBS = ["create", "update", "patch", "delete", "deletecollection"];

// Clowder is never limited to a `clowder-` namespace, so only cluster-wide grants apply in this one.
// It doesn't have to exist.
const UNBOUND_NAMESPACE = "clowder-unbound";

// What Clowder needs to deploy into a namespace, as checked when a cluster is added. Never add to
// it: tokens from an older `service-account.yaml` would stop passing. New permissions go in
// `OPTIONAL_ACCESS`.
const REQUIRED_ACCESS: Access[] = [
    { verb: "list", group: "", resource: "pods" },
    { verb: "get", group: "", resource: "pods", subresource: "log" },
    ...MANAGED_KINDS.flatMap((kind) => DEPLOY_VERBS.map((verb) => ({ verb, ...kind }))),
];

// The same in each namespace a token is limited to. Deploying reads the namespace instead of creating it.
const LIMITED_ACCESS: Access[] = [
    { verb: "get", group: "", resource: "namespaces" },
    ...REQUIRED_ACCESS,
];

// What each optional feature needs on top of `REQUIRED_ACCESS`; a token without it only loses that feature.
const OPTIONAL_ACCESS: Record<KubernetesCapability, Access[]> = {
    // The websocket upgrade is a `get`; Kubernetes 1.35+ also checks `create`.
    exec: [
        { verb: "get", group: "", resource: "pods", subresource: "exec" },
        { verb: "create", group: "", resource: "pods", subresource: "exec" },
    ],
    volumes: [{ verb: "list", group: "storage.k8s.io", resource: "storageclasses" }],
    // Listing them, so routes attach to a Gateway that exists and admits the project; a Gateway
    // that selects namespaces by label needs the project namespace's labels.
    gateways: [
        { verb: "get", group: "gateway.networking.k8s.io", resource: "gateways" },
        { verb: "list", group: "gateway.networking.k8s.io", resource: "gateways" },
        { verb: "get", group: "", resource: "namespaces" },
    ],
    // Listing them, so Ingresses name a class the cluster has.
    ingress: [{ verb: "list", group: "networking.k8s.io", resource: "ingressclasses" }],
    // Reading what runs in every namespace, to import workloads onto a canvas without deploying them.
    workloads: OBSERVED_RESOURCES.flatMap((resource) =>
        resource.resource === "jobs" || resource.resource === "httproutes"
            ? []
            : [
                  { verb: "get", ...resource },
                  { verb: "list", ...resource },
              ],
    ),
    // Reading the monitoring database: a Role in clowder-system, scoped to greptime:4000.
    observability: [
        {
            verb: "create",
            group: "",
            resource: "services",
            subresource: "proxy",
            name: "greptime:4000",
            namespace: "clowder-system",
        },
    ],
};

// What each optional feature needs installed on the cluster, besides permissions.
const PREREQUISITES: Record<KubernetesCapability, string | null> = {
    exec: null,
    volumes: "a default StorageClass",
    gateways: "the Gateway API",
    ingress: "an Ingress controller with an IngressClass",
    observability: "Clowder's monitoring components running in clowder-system",
    workloads: null,
};

// The components stack's log and metrics collector.
const ALLOY_DAEMONSET = "/apis/apps/v1/namespaces/clowder-system/daemonsets/alloy";

// Cap simultaneous SelfSubjectAccessReview requests so API server burst limits aren't tripped.
const REVIEW_CONCURRENCY = 10;

const versionSchema = v.object({ gitVersion: v.string() });

const daemonSetSchema = v.object({
    status: v.optional(v.object({ numberReady: v.optional(v.number(), 0) }), {}),
});

const ruleSchema = v.object({
    verbs: v.array(v.string()),
    apiGroups: v.optional(v.array(v.string()), []),
    resources: v.optional(v.array(v.string()), []),
});

const rulesSchema = v.object({
    status: v.object({ resourceRules: v.array(ruleSchema), incomplete: v.boolean() }),
});

const reviewSchema = v.object({ status: v.object({ allowed: v.boolean() }) });

/** `patch apps/deployments`, `create pods/exec`. */
function accessName(access: Access) {
    return `${access.verb} ${access.group ? `${access.group}/` : ""}${access.resource}${access.subresource ? `/${access.subresource}` : ""}`;
}

/** Whether reading `resource` everywhere is part of the workloads view, which a limited token may have. */
function observed({ group, resource, subresource }: Omit<Access, "verb">) {
    return (
        !subresource &&
        OBSERVED_RESOURCES.some((item) => item.group === group && item.resource === resource)
    );
}

/**
 * Whether a cluster-wide rule gives access to `LIMITED_RESOURCES` beyond reading what the workloads
 * view reads, or more than reading namespaces.
 */
function crossesLimit({ verbs, apiGroups, resources }: v.InferOutput<typeof ruleSchema>) {
    const covers = ({ group, resource, subresource }: Omit<Access, "verb">) => {
        const names = subresource
            ? ["*", `${resource}/*`, `${resource}/${subresource}`, `*/${subresource}`]
            : ["*", resource];

        return (
            (apiGroups.includes("*") || apiGroups.includes(group)) &&
            names.some((name) => resources.includes(name))
        );
    };

    const writes = verbs.some((verb) => !READ_VERBS.includes(verb));

    return (
        LIMITED_RESOURCES.some((resource) => covers(resource) && (writes || !observed(resource))) ||
        (covers({ group: "", resource: "namespaces" }) && writes)
    );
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
        ? `This needs ${needs}. The cluster's page has the command that grants it.`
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
    /** Optional features the cluster supports, each with its permissions and prerequisites. */
    capabilities: Record<KubernetesCapability, boolean>;
    /** Optional permissions the token lacks, which re-applying `service-account.yaml` grants. */
    missingOptional: string[];
    /** Capabilities whose probe failed, so their `false` may be a passing error. */
    failed: KubernetesCapability[];
    /** With `namespaces`: the token reaches what Clowder deploys in every other namespace too. */
    unlimited: boolean;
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

/**
 * Whether Alloy runs on some node. GKE Autopilot and EKS Fargate accept the DaemonSet but can't
 * run it (no hostPath), so it exists there with no ready pods.
 */
async function collecting(client: KubernetesClient, signal?: AbortSignal) {
    try {
        const { status } = await client.json(daemonSetSchema, "GET", ALLOY_DAEMONSET, { signal });

        return status.numberReady > 0;
    } catch (error) {
        if (error instanceof KubernetesApiError && error.status === 404) return false;

        throw error;
    }
}

/**
 * Checks that the API server answers and that the token can do what Clowder needs: in every
 * namespace, which it may also create, or only in `namespaces`, where RoleBindings are enough.
 */
export async function checkCluster(
    client: KubernetesClient,
    signal?: AbortSignal,
    namespaces?: string[] | null,
): Promise<ClusterCheck> {
    const { gitVersion } = await client.json(versionSchema, "GET", "/version", { signal });

    let activeReviews = 0;
    const reviewQueue: (() => void)[] = [];

    const allowed = async (access: Access): Promise<boolean> => {
        if (activeReviews >= REVIEW_CONCURRENCY) {
            await new Promise<void>((resolve) => {
                reviewQueue.push(resolve);
            });
        }

        activeReviews++;

        try {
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
        } finally {
            activeReviews--;
            reviewQueue.shift()?.();
        }
    };

    const reachesEveryNamespace = async () => {
        const { status } = await client.json(
            rulesSchema,
            "POST",
            "/apis/authorization.k8s.io/v1/selfsubjectrulesreviews",
            {
                contentType: "application/json",
                body: JSON.stringify({
                    apiVersion: "authorization.k8s.io/v1",
                    kind: "SelfSubjectRulesReview",
                    spec: { namespace: UNBOUND_NAMESPACE },
                }),
                signal,
            },
        );

        if (status.resourceRules.some(crossesLimit)) return true;

        if (!status.incomplete) return false;

        // GKE's and EKS' webhook authorizers can't list what they grant, but do answer for each
        // access. One verb at a time, as API servers limit bursts.
        for (const verb of [...READ_VERBS, ...WRITE_VERBS]) {
            const resources: Omit<Access, "verb">[] = [
                ...LIMITED_RESOURCES.flatMap((resource) =>
                    READ_VERBS.includes(verb) && observed(resource)
                        ? []
                        : [{ ...resource, namespace: UNBOUND_NAMESPACE }],
                ),
                ...(WRITE_VERBS.includes(verb) ? [{ group: "", resource: "namespaces" }] : []),
            ];

            const results = await Promise.all(
                resources.map((resource) => allowed({ verb, ...resource })),
            );

            if (results.includes(true)) return true;
        }

        return false;
    };

    const lacking = async (accesses: Access[]) => {
        const results = await Promise.all(accesses.map(allowed));

        return accesses.flatMap((access, index) => (results[index] ? [] : [accessName(access)]));
    };

    const lackingIn = async (targets: string[], accesses: Access[]) => {
        const missing: string[] = [];

        // One namespace at a time: each is some 60 requests, and API servers limit bursts.
        for (const namespace of targets) {
            const names = await lacking(accesses.map((access) => ({ ...access, namespace })));

            // Without a RoleBinding all of them are missing, which needs no list.
            if (accesses === LIMITED_ACCESS && names.length === accesses.length)
                missing.push(`deploy into ${namespace}`);
            else missing.push(...names.map((name) => `${name} in ${namespace}`));
        }

        return missing;
    };

    // An optional feature's probe; a failure turns off that feature, never the whole check.
    const probe = async (capability: KubernetesCapability, run: () => Promise<boolean>) => {
        try {
            return { ok: await run(), failed: false };
        } catch (error) {
            if (signal?.aborted) throw error;

            console.warn(`Checking the Kubernetes ${capability} capability failed:`, error);

            return { ok: false, failed: true };
        }
    };

    const [missing, exec, unlimited, volumes, gateways, ingress, observability, workloads] =
        await Promise.all([
            namespaces
                ? lackingIn(namespaces, LIMITED_ACCESS)
                : lacking([...CREATE_NAMESPACE_ACCESS, ...REQUIRED_ACCESS]),
            namespaces
                ? lackingIn(namespaces, OPTIONAL_ACCESS.exec)
                : lacking(OPTIONAL_ACCESS.exec),
            namespaces ? reachesEveryNamespace() : true,
            lacking(OPTIONAL_ACCESS.volumes),
            // `LIMITED_ACCESS` has reading the namespaces.
            namespaces
                ? lacking(
                      OPTIONAL_ACCESS.gateways.filter(({ resource }) => resource !== "namespaces"),
                  )
                : lacking(OPTIONAL_ACCESS.gateways),
            lacking(OPTIONAL_ACCESS.ingress),
            lacking(OPTIONAL_ACCESS.observability),
            lacking(OPTIONAL_ACCESS.workloads),
        ]);

    const skipped = { ok: false, failed: false };

    const [volumesProbe, gatewaysProbe, ingressProbe, observabilityProbe] = await Promise.all([
        // Listing StorageClasses is itself optional, so an older token isn't asked to.
        volumes.length === 0
            ? probe("volumes", async () =>
                  (await storageClasses(client, signal)).some((storage) => storage.isDefault),
              )
            : skipped,
        gateways.length === 0
            ? probe("gateways", () => exists(client, "/apis/gateway.networking.k8s.io/v1", signal))
            : skipped,
        ingress.length === 0
            ? probe("ingress", async () => (await ingressClasses(client, signal)).length > 0)
            : skipped,
        observability.length === 0
            ? probe("observability", () => collecting(client, signal))
            : skipped,
    ]);

    const probeResults: [KubernetesCapability, { ok: boolean; failed: boolean }][] = [
        ["volumes", volumesProbe],
        ["gateways", gatewaysProbe],
        ["ingress", ingressProbe],
        ["observability", observabilityProbe],
    ];

    const failed = probeResults.flatMap(([capability, result]) =>
        result.failed ? [capability] : [],
    );

    const capabilities = {
        exec: exec.length === 0,
        volumes: volumesProbe.ok,
        gateways: gatewaysProbe.ok,
        ingress: ingressProbe.ok,
        observability: observabilityProbe.ok,
        workloads: workloads.length === 0,
    };

    return {
        version: gitVersion,
        distribution: kubernetesDistribution(gitVersion),
        missing,
        capabilities,
        missingOptional: [
            ...exec,
            ...volumes,
            ...gateways,
            ...ingress,
            ...observability,
            ...workloads,
        ],
        failed,
        unlimited,
    };
}
