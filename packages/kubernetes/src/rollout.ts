import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";
import { resourcePath, type ResourceType } from "./apply";
import type { KubernetesClient } from "./client";

const count = v.optional(v.number(), 0);

const workloadSchema = v.object({
    metadata: v.object({ generation: v.optional(v.number(), 0) }),
    spec: v.object({
        replicas: v.optional(v.number(), 1),
        updateStrategy: v.optional(
            v.object({
                type: v.optional(v.string()),
                rollingUpdate: v.optional(v.object({ partition: v.optional(v.number()) })),
            }),
            {},
        ),
    }),
    status: v.optional(
        v.object({
            observedGeneration: count,
            replicas: count,
            updatedReplicas: count,
            readyReplicas: count,
            availableReplicas: count,
            currentRevision: v.optional(v.string()),
            updateRevision: v.optional(v.string()),
            desiredNumberScheduled: count,
            updatedNumberScheduled: count,
            numberAvailable: count,
            conditions: v.optional(
                v.array(
                    v.object({
                        type: v.string(),
                        status: v.optional(v.string()),
                        reason: v.optional(v.string()),
                        message: v.optional(v.string()),
                    }),
                ),
                [],
            ),
        }),
        {},
    ),
});

type Workload = v.InferOutput<typeof workloadSchema>;

// Long enough for what passes by itself: a new namespace's ServiceAccount, a webhook restarting, or
// a quota still held by pods that are stopping.
const REPLICA_FAILURE_MS = 60_000;

export type RolloutState = "progressing" | "ready" | "failed";

/** Whether a workload finished rolling out, following `kubectl rollout status`. */
export function rolloutState(kind: string, workload: Workload): RolloutState {
    // Missing status fields parse as 0, like a workload the controller hasn't seen yet.
    const { metadata, spec, status } = workload;

    if (status.observedGeneration < metadata.generation) return "progressing";

    if (kind === "Deployment") {
        const deadline = status.conditions.some(
            (condition) =>
                condition.type === "Progressing" && condition.reason === "ProgressDeadlineExceeded",
        );

        if (deadline) return "failed";

        return status.updatedReplicas >= spec.replicas &&
            status.replicas <= status.updatedReplicas &&
            status.availableReplicas >= status.updatedReplicas
            ? "ready"
            : "progressing";
    }

    // Pods stay on their old revision until someone deletes them.
    const onDelete = spec.updateStrategy.type === "OnDelete";

    if (kind === "StatefulSet") {
        if (onDelete) return "ready";

        if (status.readyReplicas < spec.replicas) return "progressing";

        // Pods below the partition stay on the old revision on purpose.
        const partition = spec.updateStrategy.rollingUpdate?.partition;

        // The API server defaults it to 0, which leaves nothing on the old revision.
        if (partition !== undefined && partition > 0)
            return status.updatedReplicas >= spec.replicas - partition ? "ready" : "progressing";

        return status.updatedReplicas >= spec.replicas &&
            status.currentRevision === status.updateRevision
            ? "ready"
            : "progressing";
    }

    return (onDelete || status.updatedNumberScheduled >= status.desiredNumberScheduled) &&
        status.numberAvailable >= status.desiredNumberScheduled
        ? "ready"
        : "progressing";
}

/**
 * `kubectl rollout restart`: stamps the pod template so every pod is replaced. Its own field
 * manager owns the annotation, so the next deploy's apply leaves it instead of rolling out again.
 */
export async function restartWorkload(
    client: KubernetesClient,
    type: ResourceType,
    namespace: string,
    name: string,
    signal?: AbortSignal,
) {
    const annotations = { "kubectl.kubernetes.io/restartedAt": new Date().toISOString() };

    await client.send(
        "PATCH",
        `${resourcePath(type, namespace, name)}?fieldManager=clowder-restart`,
        {
            contentType: "application/merge-patch+json",
            body: JSON.stringify({ spec: { template: { metadata: { annotations } } } }),
            signal,
        },
    );
}

/**
 * Polls a workload until it is ready, its Deployment deadline passes, `timeoutMs` runs out, or the
 * API server has refused every new pod of a Deployment for a minute, as Pod Security does. `reason`
 * is why it refuses pods.
 * shortcut: polls every 2s instead of watching; switch to `?watch=1` if clusters get many deploys.
 */
export async function waitForRollout(
    client: KubernetesClient,
    type: ResourceType,
    namespace: string,
    name: string,
    timeoutMs: number,
    signal?: AbortSignal,
    // Tests poll faster than the API server should be.
    pollMs = 2_000,
): Promise<{ state: Exclude<RolloutState, "progressing">; reason?: string }> {
    const deadline = Date.now() + timeoutMs;
    let failedBefore = false;
    let refusedSince: number | undefined;

    for (;;) {
        const workload = await client.json(
            workloadSchema,
            "GET",
            resourcePath(type, namespace, name),
            { signal },
        );

        const state = rolloutState(type.kind, workload);
        const { metadata, status } = workload;

        const reason = status.conditions.find(
            (condition) => condition.type === "ReplicaFailure" && condition.status === "True",
        )?.message;

        // With some new pods running, the rollout may still free what the others wait for.
        const refused =
            reason !== undefined &&
            status.updatedReplicas === 0 &&
            status.observedGeneration >= metadata.generation;

        refusedSince = refused ? (refusedSince ?? Date.now()) : undefined;

        // Going back to a template whose ReplicaSet exists keeps the last rollout's deadline
        // condition until the controller's next sync, so a failure only counts when seen twice.
        if (state === "failed" && !failedBefore) failedBefore = true;
        else if (state !== "progressing") return { state, reason };
        else failedBefore = false;

        if (
            Date.now() >= deadline ||
            (refusedSince !== undefined && Date.now() - refusedSince >= REPLICA_FAILURE_MS)
        )
            return { state: "failed", reason };

        await delay(pollMs, undefined, { signal });
    }
}
