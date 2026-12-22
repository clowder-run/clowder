import * as v from "valibot";
import { KubernetesApiError, type KubernetesClient } from "./client";
import { storageBytes } from "./documents";
import { initProblems, podListSchema, STARTING, type Pod } from "./pods";

const nodeListSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({
                name: v.string(),
                labels: v.optional(v.record(v.string(), v.string()), {}),
            }),
            spec: v.optional(v.object({ unschedulable: v.optional(v.boolean(), false) }), {}),
            status: v.optional(
                v.object({
                    allocatable: v.optional(v.record(v.string(), v.string()), {}),
                    conditions: v.optional(
                        v.array(v.object({ type: v.string(), status: v.string() })),
                        [],
                    ),
                    nodeInfo: v.optional(v.object({ kubeletVersion: v.string() })),
                }),
                {},
            ),
        }),
    ),
});

const ROLE_LABEL = "node-role.kubernetes.io/";

// Finished pods (Jobs' past runs) hold no resources and say nothing about what runs now.
export const isLive = (pod: Pod) =>
    pod.status.phase !== "Succeeded" && pod.status.phase !== "Failed";

/** Cores in a CPU quantity like `4`, `250m` or `0.5`; 0 for one Clowder doesn't read. */
export function cpuCores(quantity: string) {
    const match = /^(\d+(?:\.\d+)?)(m)?$/u.exec(quantity.trim());

    if (!match) return 0;

    return Number(match[1]) / (match[2] ? 1000 : 1);
}

/** What the pod's containers request, in cores and bytes. */
function requests(pod: Pod) {
    return pod.spec.containers.reduce(
        (total, { resources }) => ({
            cpu: total.cpu + cpuCores(resources?.requests?.cpu ?? "0"),
            memory: total.memory + (storageBytes(resources?.requests?.memory ?? "0") ?? 0),
        }),
        { cpu: 0, memory: 0 },
    );
}

/** Running, still starting (or never scheduled), or failing: a container that crashes or can't pull. */
export function podState(pod: Pod) {
    const crashing = pod.status.containerStatuses.some(
        ({ state }) => state.waiting?.reason && !STARTING.has(state.waiting.reason),
    );

    if (crashing || initProblems(pod).length > 0 || pod.status.phase === "Failed") return "failing";

    return pod.status.phase === "Running" ? "running" : "pending";
}

/** Null when the token can't, so the page says how to allow it instead of failing. */
async function forbiddenAsNull<T>(request: Promise<T>) {
    try {
        return await request;
    } catch (error) {
        if (error instanceof KubernetesApiError && error.status === 403) return null;

        throw error;
    }
}

/** Every pod in the cluster, or null for a token limited to some namespaces. */
export async function clusterPods(client: KubernetesClient, signal?: AbortSignal) {
    const list = await forbiddenAsNull(
        client.json(podListSchema, "GET", "/api/v1/pods", { signal }),
    );

    return list?.items ?? null;
}

/** The pods in one namespace; a namespace that doesn't exist yet has none. */
export async function namespacePods(
    client: KubernetesClient,
    namespace: string,
    signal?: AbortSignal,
) {
    const list = await forbiddenAsNull(
        client.json(
            podListSchema,
            "GET",
            `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`,
            {
                signal,
            },
        ),
    );

    return list?.items ?? [];
}

/**
 * The cluster's nodes with what their pods request, or null when the token can't list nodes.
 * Without `pods` (a token limited to some namespaces) requests are unknown, so null.
 */
export async function clusterNodes(
    client: KubernetesClient,
    pods: Pod[] | null,
    signal?: AbortSignal,
) {
    const list = await forbiddenAsNull(
        client.json(nodeListSchema, "GET", "/api/v1/nodes", { signal }),
    );

    if (!list) return null;

    return list.items.map(({ metadata, spec, status }) => {
        const own = pods?.filter((pod) => pod.spec.nodeName === metadata.name && isLive(pod));

        const requested = own?.map(requests).reduce(
            (total, request) => ({
                cpu: total.cpu + request.cpu,
                memory: total.memory + request.memory,
            }),
            { cpu: 0, memory: 0 },
        );

        return {
            name: metadata.name,
            ready: status.conditions.some(
                (condition) => condition.type === "Ready" && condition.status === "True",
            ),
            schedulable: !spec.unschedulable,
            roles: Object.keys(metadata.labels).flatMap((label) =>
                label.startsWith(ROLE_LABEL) ? [label.slice(ROLE_LABEL.length)] : [],
            ),
            kubeletVersion: status.nodeInfo?.kubeletVersion ?? null,
            cpu: {
                allocatable: cpuCores(status.allocatable.cpu ?? "0"),
                requested: requested?.cpu ?? null,
            },
            memory: {
                allocatable: storageBytes(status.allocatable.memory ?? "0") ?? 0,
                requested: requested?.memory ?? null,
            },
            pods: own?.length ?? null,
        };
    });
}
