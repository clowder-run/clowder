import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import type { resources } from "@clowder/db/schema/index";
import { kubernetesClient, type KubernetesClient } from "@clowder/kubernetes/client";
import { projectNamespace } from "@clowder/kubernetes/manifests";
import {
    listResourcePods,
    logWorkloadNames,
    podLogLines,
    podWorkload,
    resourcePods,
    watchResourcePods,
    type Pod,
} from "@clowder/kubernetes/pods";
import { ORPCError } from "@orpc/server";
import { setTimeout as sleep } from "node:timers/promises";

import type { ResourceLog, ResourceLogEvent } from "../routers/resources/logs";

type Resource = typeof resources.$inferSelect;

// Like the Uncloud stream's replay: enough to see why a pod just failed.
const TAIL_LINES = 200;

// Container reads pause past this many buffered lines, until the viewer catches up.
const MAX_QUEUED = 1_000;

// How long a failed pod list or watch waits before listing again.
const RETRY_MS = 5_000;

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
function logServices(spec: string | null, pods: Pod[]) {
    let workloads: string[] = [];

    try {
        workloads = logWorkloadNames(spec ?? "");
    } catch {
        // Pods of manifests that no longer parse keep their own names.
    }

    const owners = pods.map((pod) => podWorkload(pod, workloads));

    return [...new Set([...workloads, ...owners])].map((name) => ({
        id: name,
        name,
        pods: pods.filter((_, index) => owners[index] === name),
    }));
}

/** `logServices` of the resource's pods now. */
export async function kubernetesLogServices(target: Target, signal?: AbortSignal) {
    const pods = await resourcePods(target.client, target.namespace, [target.resource.id], signal);

    return logServices(target.resource.spec, pods);
}

/**
 * A log line's timestamp as a string that sorts by time. The kubelet writes RFC3339Nano in the
 * node's offset and drops trailing zeros, so the timestamps themselves don't sort.
 */
export function logInstant(timestamp: string) {
    const [, seconds = "", fraction = "", zone = ""] =
        /^([^.]+?)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/u.exec(timestamp) ?? [];

    return `${String(Date.parse(seconds + zone)).padStart(16, "0")}.${fraction.padEnd(9, "0")}`;
}

// A pending pod's containers have no logs to read yet.
const started = (pod: Pod) => pod.status.phase !== undefined && pod.status.phase !== "Pending";

/**
 * The live log stream for a Kubernetes resource, in the Uncloud stream's events. It watches the
 * resource's pods, so a rollout's new pods are followed as they start, and runs until `signal`.
 */
export async function* kubernetesLogEvents(
    target: Target,
    names: string[] | undefined,
    signal: AbortSignal,
): AsyncGenerator<ResourceLogEvent> {
    const { client, namespace, resource } = target;

    const listed = await listResourcePods(client, namespace, [resource.id], signal);

    // By UID: a StatefulSet's replacement pod has its predecessor's name.
    const pods = new Map(listed.items.map((pod) => [pod.metadata.uid, pod]));

    const queue: ResourceLogEvent[] = [];

    let wake = () => {};

    const push = (event: ResourceLogEvent) => {
        queue.push(event);
        wake();
    };

    // Resolved whenever the queue is emptied, or the stream ends, to resume paused readers.
    let drained = Promise.withResolvers<void>();

    const stop = () => {
        drained.resolve();
        wake();
    };

    signal.addEventListener("abort", stop, { once: true });

    let shown = "";

    // There's no log history without monitoring, so only the live tail exists.
    const showServices = () => {
        const services = logServices(resource.spec, [...pods.values()]);
        const ids = services.map((service) => service.id).join("\n");

        if (ids === shown) return;

        shown = ids;
        push({
            type: "services",
            services: services.map(({ id, name }) => ({ id, name })),
            historyAvailable: false,
            retentionDays: null,
        });

        for (const service of services)
            if (!names || names.includes(service.name))
                push({ type: "status", serviceId: service.id, state: "connected" });
    };

    // Containers being read, by pod UID and name: one reader each, whichever run it serves, since
    // the log API always serves the current run.
    const following = new Set<string>();

    // Runs whose stream ended, and each container's last line, so a dropped stream picks up there.
    const ended = new Set<string>();
    const lastRead = new Map<string, string>();

    const readContainer = async (
        pod: Pod,
        service: string,
        container: string,
        run: string,
        tail: boolean,
    ) => {
        const key = `${pod.metadata.uid}/${container}`;
        const since = lastRead.get(key);

        // A reopened run clears its error once lines flow again, not before the request answers.
        let recovering = ended.has(run);

        try {
            for await (const line of podLogLines(client, namespace, pod.metadata.name, {
                container,
                follow: true,
                ...(since || !tail
                    ? { sinceTime: since ?? pod.status.startTime }
                    : { tailLines: TAIL_LINES }),
                timestamps: true,
                signal,
            })) {
                const space = line.indexOf(" ");
                const timestamp = line.slice(0, space);

                // `sinceTime` may round down, so a reopened stream repeats lines it already sent.
                if (since && logInstant(timestamp) <= logInstant(since)) continue;

                lastRead.set(key, timestamp);

                if (recovering) {
                    recovering = false;
                    push({ type: "status", serviceId: service, state: "connected" });
                }

                const log: ResourceLog = {
                    timestamp,
                    serviceId: pod.metadata.name,
                    serviceName: service,
                    message: line.slice(space + 1),
                    machine: null,
                    container,
                    stream: null,
                };

                push({ type: "logs", logs: [log] });

                if (queue.length >= MAX_QUEUED && !signal.aborted) await drained.promise;
            }
        } catch (error) {
            if (!signal.aborted)
                push({
                    type: "status",
                    // A service's ID is its workload's name.
                    serviceId: service,
                    state: "error",
                    message: error instanceof Error ? error.message : undefined,
                });
        } finally {
            if (!signal.aborted) {
                following.delete(key);
                ended.add(run);

                // The next pod event or re-list may be an hour away, so look again after a backoff.
                void sleep(RETRY_MS, undefined, { signal }).then(
                    () => follow(false),
                    () => {},
                );
            }
        }
    };

    // Pods running when the stream opens replay their recent lines; later ones all since they started.
    const follow = (tail: boolean) => {
        for (const service of logServices(resource.spec, [...pods.values()])) {
            if (names && !names.includes(service.name)) continue;

            for (const pod of service.pods.filter(started))
                for (const { name } of pod.spec.containers) {
                    const status = pod.status.containerStatuses.find((item) => item.name === name);
                    const key = `${pod.metadata.uid}/${name}`;
                    const run = `${key}/${status?.restartCount ?? 0}`;

                    if (following.has(key)) continue;

                    // An ended run reopens while its container runs: the API server or a proxy dropped it.
                    if (ended.has(run) && status?.state.running === undefined) continue;

                    // Clears an error a crashed run left on the service.
                    if (!tail && !ended.has(run))
                        push({ type: "status", serviceId: service.id, state: "connected" });

                    following.add(key);
                    void readContainer(pod, service.name, name, run, tail);
                }
        }
    };

    showServices();
    follow(true);

    // Watches end on the API server's timeout, or with a 410 Gone once the list is too old to
    // watch from; either way, list again. A deleted pod's streams end by themselves.
    void (async () => {
        let { resourceVersion } = listed;
        let relist = false;

        while (!signal.aborted) {
            try {
                if (relist) {
                    const current = await listResourcePods(
                        client,
                        namespace,
                        [resource.id],
                        signal,
                    );

                    resourceVersion = current.resourceVersion;
                    pods.clear();

                    for (const pod of current.items) pods.set(pod.metadata.uid, pod);

                    showServices();
                    follow(false);
                }

                relist = true;

                for await (const { type, pod } of watchResourcePods(
                    client,
                    namespace,
                    [resource.id],
                    resourceVersion,
                    signal,
                )) {
                    if (type === "DELETED") pods.delete(pod.metadata.uid);
                    else pods.set(pod.metadata.uid, pod);

                    showServices();
                    follow(false);
                }
            } catch (error) {
                if (signal.aborted) return;

                // A token without `watch pods` lands here every time, so it polls instead.
                console.warn("Watching a resource's pods failed:", error);
                await sleep(RETRY_MS, undefined, { signal }).catch(() => {});
            }
        }
    })();

    while (!signal.aborted) {
        // Single-threaded: nothing can push between this check and `wake` being replaced.
        if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));

        const logs = queue.flatMap((event) => (event.type === "logs" ? event.logs : []));
        const others = queue.filter((event) => event.type !== "logs");

        queue.length = 0;
        drained.resolve();
        drained = Promise.withResolvers();

        yield* others;

        if (logs.length) yield { type: "logs", logs };
    }
}
