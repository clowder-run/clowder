import * as v from "valibot";
import { resourcePath, type ResourceType } from "./apply";
import type { KubernetesClient } from "./client";
import {
    autoscaledWorkloads,
    objectName,
    RESOURCE_LABEL,
    stopBlocker,
    WORKLOAD_KINDS,
    type KubernetesObject,
} from "./manifests";
import { initProblems, podProblems, podWorkload, resourcePods, STARTING, type Pod } from "./pods";

/**
 * A container in the shape Uncloud reports them (Docker inspect fields), so the canvas reads both
 * kinds alike. `stopBlocked` says why Stop can't take its resource to zero, and `unreadable` why its
 * state isn't known, never quoting the cluster.
 */
export type RuntimeContainer = {
    container: {
        Id: string;
        Name: string;
        Config: { Image: string };
        State: { Status: string; Health: { Status: string }; Error?: string };
    };
    machineId: string;
    machineName: string;
    service: string;
    stopBlocked?: string;
    unreadable?: string;
};

// The kinds Stop scales, where they're served. DaemonSets can't be scaled to zero.
const SCALABLE: ResourceType[] = [
    { apiVersion: "apps/v1", kind: "Deployment", plural: "deployments", namespaced: true },
    { apiVersion: "apps/v1", kind: "StatefulSet", plural: "statefulsets", namespaced: true },
    { apiVersion: "batch/v1", kind: "CronJob", plural: "cronjobs", namespaced: true },
];

const scaleSchema = v.object({
    replicas: v.optional(v.number(), 1),
    suspend: v.optional(v.boolean(), false),
});

const scalableListSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({
                name: v.string(),
                labels: v.optional(v.record(v.string(), v.string()), {}),
            }),
            spec: scaleSchema,
        }),
    ),
});

const specSchema = v.looseObject({ spec: v.optional(v.looseObject(scaleSchema.entries), {}) });

// Finished pods (a CronJob's past runs) say nothing about what runs now.
const LIVE_PHASES = new Set(["Pending", "Running", "Unknown"]);

/** A pod's containers as the canvas reads them; finished and terminating pods have none. */
export function podContainers(pod: Pod, service: string): RuntimeContainer[] {
    const { metadata, spec, status } = pod;

    if (metadata.deletionTimestamp || !LIVE_PHASES.has(status.phase ?? "Pending")) return [];

    // A crashing init container leaves the others in PodInitializing, which alone looks normal.
    const stuck =
        initProblems(pod).length > 0 ||
        status.conditions.some(
            (condition) => condition.type === "PodScheduled" && condition.status === "False",
        );

    return spec.containers.map((container) => {
        const current = status.containerStatuses.find((item) => item.name === container.name);
        const { running, waiting, terminated } = current?.state ?? {};

        const failing =
            stuck ||
            terminated !== undefined ||
            (waiting?.reason !== undefined && !STARTING.has(waiting.reason));

        const name =
            spec.containers.length > 1 ? `${metadata.name}/${container.name}` : metadata.name;

        return {
            container: {
                Id: `${metadata.name}/${container.name}`,
                Name: name,
                Config: { Image: container.image ?? "" },
                // "exited" is left to stopped workloads: a crashed container restarts.
                State: {
                    Status: running
                        ? "running"
                        : terminated || current?.restartCount
                          ? "restarting"
                          : "created",
                    Health: {
                        Status:
                            running && current?.ready
                                ? "healthy"
                                : failing
                                  ? "unhealthy"
                                  : "starting",
                    },
                    Error: failing ? podProblems([pod]).join("; ") || undefined : undefined,
                },
            },
            machineId: spec.nodeName ?? "",
            machineName: spec.nodeName ?? "",
            service,
        };
    });
}

/**
 * A workload with no pods to show: exited when stopped (no replicas, or a suspended CronJob), else
 * a CronJob waiting for its schedule.
 */
export function workloadPlaceholder(
    kind: string,
    name: string,
    stopped: boolean,
): RuntimeContainer {
    return {
        container: {
            Id: `${kind}/${name}`,
            Name: name,
            Config: { Image: "" },
            State: stopped
                ? { Status: "exited", Health: { Status: "none" } }
                : { Status: "running", Health: { Status: "scheduled" } },
        },
        machineId: "",
        machineName: "",
        service: name,
    };
}

/**
 * What each resource runs in a project's namespace, keyed by resource id: its pods' containers and a
 * placeholder for each stopped workload and each CronJob, from one pod list and one list per
 * scalable kind. `resources` holds each one's deployed manifests, which name its workloads; one
 * without workloads (only a ConfigMap, or manifests that no longer parse) is left out, since it has
 * nothing that could be offline.
 */
export async function runtimeContainers(
    client: KubernetesClient,
    namespace: string,
    resources: { id: string; objects: KubernetesObject[] }[],
    signal?: AbortSignal,
) {
    if (resources.length === 0) return new Map<string, RuntimeContainer[]>();

    const ids = resources.map((resource) => resource.id);
    const selector = encodeURIComponent(`${RESOURCE_LABEL} in (${ids.join(",")})`);

    const [pods, ...lists] = await Promise.all([
        resourcePods(client, namespace, ids, signal),
        ...SCALABLE.map((type) =>
            client.json(
                scalableListSchema,
                "GET",
                `${resourcePath(type, namespace)}?labelSelector=${selector}`,
                { signal },
            ),
        ),
    ]);

    return new Map(
        resources.flatMap(({ id, objects }): [string, RuntimeContainer[]][] => {
            const workloads = objects.flatMap((object) =>
                WORKLOAD_KINDS.has(object.kind) || object.kind === "CronJob"
                    ? [object.metadata.name]
                    : [],
            );

            if (workloads.length === 0) return [];

            const live = pods.flatMap((pod) =>
                pod.metadata.labels?.[RESOURCE_LABEL] === id
                    ? podContainers(pod, podWorkload(pod, workloads))
                    : [],
            );

            const placeholders = lists.flatMap(({ items }, index) => {
                const { kind } = SCALABLE[index]!;

                return items.flatMap(({ metadata, spec }) => {
                    if (metadata.labels[RESOURCE_LABEL] !== id) return [];

                    if (kind !== "CronJob")
                        return spec.replicas === 0
                            ? [workloadPlaceholder(kind, metadata.name, true)]
                            : [];

                    // Suspending doesn't stop the Jobs already running: until they finish, their
                    // pods stand for the CronJob, so the card reads running.
                    if (spec.suspend && live.some((item) => item.service === metadata.name))
                        return [];

                    return [workloadPlaceholder(kind, metadata.name, spec.suspend)];
                });
            });

            const stopped = new Set(
                placeholders.flatMap(({ container }) =>
                    container.State.Status === "exited" ? [container.Name] : [],
                ),
            );

            // A scaled-down workload's pods are going away, but right after a Stop the controller
            // may not have marked them yet; shown, they'd make the card read "Unhealthy".
            const running = live.filter((item) => !stopped.has(item.service));

            const stopBlocked = stopBlocker(objects);

            return [
                [
                    id,
                    [...running, ...placeholders].map((item) =>
                        stopBlocked ? { ...item, stopBlocked } : item,
                    ),
                ],
            ];
        }),
    );
}

/**
 * Stops a resource's workloads in place: Deployments and StatefulSets scale to zero and CronJobs
 * are suspended. Starting restores what `objects`, its deployed manifests, set. A merge patch under
 * its own field manager, which the next deploy's forced apply takes back, so nothing records it.
 */
export async function setWorkloadsRunning(
    client: KubernetesClient,
    namespace: string,
    objects: KubernetesObject[],
    running: boolean,
    signal?: AbortSignal,
) {
    const autoscaled = autoscaledWorkloads(objects);

    for (const object of objects) {
        const type = SCALABLE.find((item) => item.kind === object.kind);

        if (!type || autoscaled.has(objectName(object))) continue;

        const { spec } = v.parse(specSchema, object);

        const patch =
            type.kind === "CronJob"
                ? { suspend: running ? spec.suspend : true }
                : { replicas: running ? spec.replicas : 0 };

        await client.send(
            "PATCH",
            `${resourcePath({ ...type, apiVersion: object.apiVersion }, namespace, object.metadata.name)}?fieldManager=clowder-scale`,
            {
                contentType: "application/merge-patch+json",
                body: JSON.stringify({ spec: patch }),
                signal,
            },
        );
    }
}
