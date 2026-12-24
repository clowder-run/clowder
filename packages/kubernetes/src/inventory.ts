import * as v from "valibot";
import { KubernetesApiError, type KubernetesClient } from "./client";
import { STORAGE_UNITS } from "./documents";
import { podListSchema, STARTING, type Pod } from "./pods";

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
                    nodeInfo: v.optional(
                        v.object({
                            kubeletVersion: v.string(),
                            osImage: v.optional(v.string()),
                            architecture: v.optional(v.string()),
                        }),
                    ),
                }),
                {},
            ),
        }),
    ),
});

const ROLE_LABEL = "node-role.kubernetes.io/";

const UNITS = new Map([...STORAGE_UNITS, ["n", 1e-9], ["u", 1e-6], ["m", 1e-3]]);

/** A Kubernetes quantity like `250m`, `1.5Gi` or `129e6` as a number; 0 for an invalid one. */
export function quantity(value: string) {
    const match = /^(\d+\.?\d*|\.\d+)(?:[eE]([+-]?\d+)|([numkMGTPE]|[KMGTPE]i))?$/u.exec(
        value.trim(),
    );

    if (!match) return 0;

    return Number(match[1]) * (match[2] ? 10 ** Number(match[2]) : UNITS.get(match[3] ?? "")!);
}

/** What the scheduler reserves for the pod, in cores or bytes. */
export function podRequest({ spec }: Pod, resource: "cpu" | "memory") {
    const of = (item: { resources?: { requests?: Record<string, string> } }) =>
        quantity(item.resources?.requests?.[resource] ?? "0");

    // Init containers run one at a time, beside the sidecars (`restartPolicy: Always`) before them.
    let sidecars = 0;
    let peak = 0;

    for (const init of spec.initContainers ?? []) {
        peak = Math.max(peak, sidecars + of(init));

        if (init.restartPolicy === "Always") sidecars += of(init);
    }

    const running = spec.containers.reduce((total, container) => total + of(container), sidecars);
    const own = spec.resources?.requests?.[resource] ? of(spec) : Math.max(running, peak);

    return own + quantity(spec.overhead?.[resource] ?? "0");
}

/** A finished pod holds no resources. */
const isFinished = ({ status }: Pod) => status.phase === "Succeeded" || status.phase === "Failed";

/**
 * Whether the pod says something about what should run now. Not one that completed or is shutting
 * down, nor a failed one with an owner, which replaced it or recorded the failure (a Job).
 */
export const isCurrent = ({ metadata, status }: Pod) =>
    status.phase !== "Succeeded" &&
    !metadata.deletionTimestamp &&
    !(status.phase === "Failed" && metadata.ownerReferences?.length);

type Problem = { reason: string; message?: string };

/** What keeps the pod from working: an eviction, or a container that crashed or can't start. */
function podFailure({ status }: Pod): Problem | undefined {
    if (status.phase === "Failed" && status.reason)
        return { reason: status.reason, message: status.message };

    const [failure] = [
        ...(status.initContainerStatuses ?? []),
        ...status.containerStatuses,
    ].flatMap(({ state: { waiting, terminated } }): Problem[] => {
        if (waiting?.reason && !STARTING.has(waiting.reason))
            return [{ reason: waiting.reason, message: waiting.message }];

        if (terminated?.exitCode)
            return [
                {
                    reason: terminated.reason ?? `Exit code ${terminated.exitCode}`,
                    message: terminated.message,
                },
            ];

        return [];
    });

    return failure ?? (status.phase === "Failed" ? { reason: "Failed" } : undefined);
}

export function podState(pod: Pod) {
    if (podFailure(pod)) return "failing";

    return pod.status.phase === "Running" ? "running" : "pending";
}

/** Why a pod isn't running. Without `values`, minus the message, which can repeat an env value. */
export function podReason(pod: Pod, values: boolean) {
    const { conditions, containerStatuses, phase } = pod.status;

    const unscheduled = conditions.find(
        ({ type, status }) => type === "PodScheduled" && status === "False",
    );

    const { reason, message }: Problem = podFailure(pod) ?? {
        reason:
            (unscheduled && (unscheduled.reason ?? "Unschedulable")) ??
            containerStatuses.find(({ state }) => state.waiting?.reason)?.state.waiting?.reason ??
            phase ??
            "Unknown",
        message: unscheduled?.message,
    };

    return values && message ? `${reason} (${message})` : reason;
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

async function listPods(client: KubernetesClient, path: string, signal?: AbortSignal) {
    const pods: Pod[] = [];
    let next: string | undefined;

    do {
        const query = new URLSearchParams({ limit: "500" });

        if (next) query.set("continue", next);

        const { metadata, items } = await client.json(podListSchema, "GET", `${path}?${query}`, {
            signal,
        });

        pods.push(...items);
        next = metadata.continue;
    } while (next);

    return pods;
}

/** Every pod in the cluster, or null when they can't be listed: the page still shows the rest. */
export async function clusterPods(client: KubernetesClient, signal?: AbortSignal) {
    return listPods(client, "/api/v1/pods", signal).catch(() => null);
}

/** The pods in one namespace, none before it exists, or null when the token can't list them. */
export async function namespacePods(
    client: KubernetesClient,
    namespace: string,
    signal?: AbortSignal,
) {
    return forbiddenAsNull(
        listPods(client, `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`, signal),
    );
}

/**
 * The cluster's nodes with what their pods request, or null when the token can't list nodes.
 * Without `pods` (as with a token limited to some namespaces) requests are unknown, so null.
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
        const own = pods?.filter((pod) => pod.spec.nodeName === metadata.name && !isFinished(pod));

        const usage = (resource: "cpu" | "memory") => ({
            allocatable: quantity(status.allocatable[resource] ?? "0"),
            requested: own?.reduce((total, pod) => total + podRequest(pod, resource), 0) ?? null,
        });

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
            os: status.nodeInfo?.osImage || null,
            arch: status.nodeInfo?.architecture || null,
            cpu: usage("cpu"),
            memory: usage("memory"),
            pods: own?.length ?? null,
        };
    });
}
