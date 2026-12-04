import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import type { resources } from "@clowder/db/schema/index";
import { kubernetesClient, type KubernetesClient } from "@clowder/kubernetes/client";
import { projectNamespace } from "@clowder/kubernetes/manifests";
import { logWorkloadNames, podLogLines, resourcePods, workloadOf } from "@clowder/kubernetes/pods";
import { ORPCError } from "@orpc/server";
import { setTimeout as sleep } from "node:timers/promises";

import type { ResourceLog, ResourceLogEvent } from "../routers/resources/logs";

type Resource = typeof resources.$inferSelect;

// Like the Uncloud stream's replay: enough to see why a pod just failed.
const TAIL_LINES = 200;

// Container reads pause past this many buffered lines, until the viewer catches up.
const MAX_QUEUED = 1_000;

// How often a stream with nothing running looks for pods again.
const IDLE_POLL_MS = 5_000;

/** Where a Kubernetes resource's pods run, and the client that reads their logs. */
type Target = { client: KubernetesClient; namespace: string; resource: Resource };

export async function kubernetesLogTarget(
    db: Database,
    clusterId: string,
    resource: Resource,
): Promise<Target> {
    const credentials = await kubernetesCredentials(db, clusterId);

    if (!credentials) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

    return {
        client: kubernetesClient(credentials),
        namespace: projectNamespace(resource.projectId),
        resource,
    };
}

/**
 * The resource's deployed workloads as log services, each with its current pods. The workload's
 * name is the id: pods change with every rollout and none run while it's scaled to zero, but its
 * stored logs stay selectable. A pod of no deployed workload is a service of its own.
 */
export async function kubernetesLogServices(target: Target, signal?: AbortSignal) {
    const pods = await resourcePods(target.client, target.namespace, [target.resource.id], signal);

    let workloads: string[] = [];

    try {
        workloads = logWorkloadNames(target.resource.spec ?? "");
    } catch {
        // Pods of manifests that no longer parse keep their own names.
    }

    const owners = pods.map((pod) => workloadOf(pod.metadata.name, workloads));

    return [...new Set([...workloads, ...owners])].map((name) => ({
        id: name,
        name,
        pods: pods.flatMap((pod, index) =>
            owners[index] === name
                ? [
                      {
                          name: pod.metadata.name,
                          containers: pod.spec.containers.map((container) => container.name),
                          // A pending pod's containers have no logs to read yet.
                          started: pod.status.phase !== undefined && pod.status.phase !== "Pending",
                      },
                  ]
                : [],
        ),
    }));
}

/** Follows each container's `pods/log`, yielding lines as they arrive until every stream ends. */
async function* followContainers(
    client: KubernetesClient,
    namespace: string,
    pods: { id: string; name: string; containers: string[] }[],
    signal: AbortSignal,
): AsyncGenerator<ResourceLogEvent> {
    const queue: ResourceLogEvent[] = [];

    let wake = () => {};

    let open = 0;

    // Resolved whenever the queue is emptied, or the stream ends, to resume paused readers.
    let drained = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => drained.resolve(), { once: true });

    for (const pod of pods)
        for (const container of pod.containers) {
            open++;

            void (async () => {
                try {
                    for await (const line of podLogLines(client, namespace, pod.id, {
                        container,
                        follow: true,
                        tailLines: TAIL_LINES,
                        timestamps: true,
                        signal,
                    })) {
                        const space = line.indexOf(" ");

                        const log: ResourceLog = {
                            timestamp: line.slice(0, space),
                            serviceId: pod.id,
                            serviceName: pod.name,
                            message: line.slice(space + 1),
                            machine: null,
                            container,
                            stream: null,
                        };

                        queue.push({ type: "logs", logs: [log] });
                        wake();

                        if (queue.length >= MAX_QUEUED && !signal.aborted) await drained.promise;
                    }
                } catch (error) {
                    if (!signal.aborted)
                        queue.push({
                            type: "status",
                            // A service's ID is its workload's name.
                            serviceId: pod.name,
                            state: "error",
                            message: error instanceof Error ? error.message : undefined,
                        });
                } finally {
                    open--;
                    wake();
                }
            })();
        }

    while (open > 0 || queue.length > 0) {
        // Single-threaded: nothing can push between this check and `wake` being replaced.
        if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));

        const logs = queue.flatMap((event) => (event.type === "logs" ? event.logs : []));
        const others = queue.filter((event) => event.type !== "logs");

        queue.length = 0;
        drained.resolve();
        drained = Promise.withResolvers();

        if (logs.length) yield { type: "logs", logs };

        yield* others;
    }
}

/** The live log stream for a Kubernetes resource, in the Uncloud stream's events. */
export async function* kubernetesLogEvents(
    target: Target,
    names: string[] | undefined,
    signal: AbortSignal,
): AsyncGenerator<ResourceLogEvent> {
    const services = await kubernetesLogServices(target, signal);

    // There's no log history without monitoring, so only the live tail exists.
    yield {
        type: "services",
        services: services.map(({ id, name }) => ({ id, name })),
        historyAvailable: false,
        retentionDays: null,
    };

    const chosen = (all: typeof services) =>
        names ? all.filter((service) => names.includes(service.name)) : all;

    let selected = chosen(services);

    for (const service of selected)
        yield { type: "status", serviceId: service.id, state: "connected" };

    // Nothing runs yet, e.g. scaled to zero or still pulling: wait for pods here, since an ended
    // stream is retried every 2s with a warning.
    while (
        !signal.aborted &&
        selected.every((service) => service.pods.every((pod) => !pod.started))
    ) {
        await sleep(IDLE_POLL_MS, undefined, { signal }).catch(() => {});

        if (!signal.aborted) selected = chosen(await kubernetesLogServices(target, signal));
    }

    // shortcut: pods that start after this (a rollout) need a reconnect to be followed.
    yield* followContainers(
        target.client,
        target.namespace,
        selected.flatMap((service) =>
            service.pods.flatMap((pod) =>
                pod.started ? [{ ...pod, id: pod.name, name: service.name }] : [],
            ),
        ),
        signal,
    );
}
