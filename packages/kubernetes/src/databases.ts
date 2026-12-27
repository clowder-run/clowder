import * as v from "valibot";
import YAML from "yaml";
import type { KubernetesDistribution } from "@clowder/db/schema/index";
import { KubernetesApiError, type KubernetesClient } from "./client";
import { parseManifestDocuments, parseManifests, RESOURCE_LABEL } from "./manifests";
import { podWorkload, resourcePods, workloadNames } from "./pods";

// A database template's StatefulSet, and the extra Service that opens it to clients outside the
// cluster: LoadBalancer where the cluster gives those an address, NodePort otherwise.

export type ExternalServiceType = "LoadBalancer" | "NodePort";

const labelsSchema = v.record(v.string(), v.string());

const statefulSetSchema = v.object({
    kind: v.literal("StatefulSet"),
    metadata: v.object({ name: v.string() }),
    spec: v.object({ selector: v.object({ matchLabels: labelsSchema }) }),
});

const serviceSchema = v.object({
    kind: v.literal("Service"),
    metadata: v.object({ name: v.string() }),
    spec: v.optional(v.object({ type: v.optional(v.string()) })),
});

const ingressSchema = v.optional(
    v.object({
        loadBalancer: v.optional(
            v.object({
                ingress: v.optional(
                    v.array(
                        v.object({ ip: v.optional(v.string()), hostname: v.optional(v.string()) }),
                    ),
                ),
            }),
        ),
    }),
);

const liveServiceSchema = v.object({
    spec: v.object({
        type: v.optional(v.string()),
        ports: v.optional(
            v.array(v.object({ port: v.number(), nodePort: v.optional(v.number()) })),
        ),
    }),
    status: ingressSchema,
});

const serviceListSchema = v.object({
    items: v.array(
        v.object({ spec: v.object({ type: v.optional(v.string()) }), status: ingressSchema }),
    ),
});

/**
 * A database resource's StatefulSet (the first one), what selects its pods, and the type of its
 * `<name>-external` Service, null without one. Throws on manifests Clowder can't deploy.
 */
export function manifestDatabase(spec: string) {
    const objects = parseManifests(spec);

    const [workload] = objects.flatMap((object) => {
        const parsed = v.safeParse(statefulSetSchema, object);

        return parsed.success ? [parsed.output] : [];
    });

    if (!workload) return;

    const name = workload.metadata.name;

    const [external = null] = objects.flatMap((object) => {
        const parsed = v.safeParse(serviceSchema, object);

        return parsed.success && parsed.output.metadata.name === `${name}-external`
            ? [parsed.output.spec?.type ?? "ClusterIP"]
            : [];
    });

    return { name, selector: workload.spec.selector.matchLabels, external };
}

type ManifestDatabase = NonNullable<ReturnType<typeof manifestDatabase>>;

/**
 * `spec` plus a `<name>-external` Service of `type` that sends `port` to the database's pods. It
 * also selects the resource's label, so another resource's pods with the same labels stay closed.
 */
export function withExternalService(
    spec: string,
    database: ManifestDatabase,
    resourceId: string,
    type: ExternalServiceType,
    port: number,
) {
    const service = {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: `${database.name}-external` },
        spec: {
            type,
            selector: { ...database.selector, [RESOURCE_LABEL]: resourceId },
            ports: [{ name: "external", port, targetPort: port }],
        },
    };

    return `${spec.trimEnd()}\n---\n${YAML.stringify(service, { indent: 4 })}`;
}

/** `spec` without a database's `<name>-external` Service; `spec` itself when it has none. */
export function withoutExternalService(spec: string) {
    let database;

    try {
        database = manifestDatabase(spec);
    } catch {
        // Manifests Clowder can't deploy have no external Service it added.
        return spec;
    }

    if (!database?.external) return spec;

    const external = `${database.name}-external`;

    return parseManifestDocuments(spec)
        .filter(
            (document) =>
                !(
                    document.get("kind") === "Service" &&
                    document.getIn(["metadata", "name"]) === external
                ),
        )
        .map((document) => document.toString())
        .join("");
}

/**
 * Whether LoadBalancer Services get an address: always on GKE and EKS, elsewhere only once one has
 * (k3s's ServiceLB, MetalLB, a cloud controller), since nothing else tells.
 */
export async function loadBalancersWork(
    client: KubernetesClient,
    distribution: KubernetesDistribution | null,
    signal?: AbortSignal,
) {
    if (distribution === "gke" || distribution === "eks") return true;

    try {
        const { items } = await client.json(serviceListSchema, "GET", "/api/v1/services", {
            signal,
        });

        return items.some(
            ({ spec, status }) =>
                spec.type === "LoadBalancer" && (status?.loadBalancer?.ingress?.length ?? 0) > 0,
        );
    } catch (error) {
        // A token limited to some namespaces can't see the others' Services.
        if (error instanceof KubernetesApiError && error.status === 403) return false;

        throw error;
    }
}

/**
 * Where clients outside the cluster reach the deployed `<name>-external` Service: the load
 * balancer's address (null until it has one), or the NodePort on the node running the database.
 * Null when the Service isn't deployed.
 */
export async function externalAddress(
    client: KubernetesClient,
    namespace: string,
    resourceId: string,
    spec: string,
    database: ManifestDatabase,
    port: number,
    signal?: AbortSignal,
) {
    const service = await client
        .json(
            liveServiceSchema,
            "GET",
            `/api/v1/namespaces/${encodeURIComponent(namespace)}/services/${encodeURIComponent(`${database.name}-external`)}`,
            { signal },
        )
        .catch((error: Error) => {
            if (error instanceof KubernetesApiError && error.status === 404) return null;

            throw error;
        });

    if (!service) return null;

    if (service.spec.type === "LoadBalancer") {
        const ingress = service.status?.loadBalancer?.ingress?.[0];

        return { host: ingress?.ip ?? ingress?.hostname ?? null, port };
    }

    const nodePort = service.spec.ports?.find((entry) => entry.port === port)?.nodePort;

    if (!nodePort) return null;

    // Every node answers a NodePort; the database's own pod names one without `list nodes`.
    const workloads = workloadNames(spec);

    const pod = (await resourcePods(client, namespace, [resourceId], signal)).find(
        (candidate) =>
            candidate.status.hostIP && podWorkload(candidate, workloads) === database.name,
    );

    return { host: pod?.status.hostIP ?? null, port: nodePort };
}
