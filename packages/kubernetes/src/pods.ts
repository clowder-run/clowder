import * as v from "valibot";
import { KubernetesApiError, type KubernetesClient } from "./client";
import { parseManifests, RESOURCE_LABEL, WORKLOAD_KINDS, WORKLOAD_LABEL } from "./manifests";

// The times can be null: Kubernetes leaves them unset on a container whose state it lost
// (`ContainerStatusUnknown`, after an eviction or a lost node).
const containerStateSchema = v.object({
    waiting: v.optional(
        v.object({ reason: v.optional(v.string()), message: v.optional(v.string()) }),
    ),
    running: v.optional(v.object({ startedAt: v.nullish(v.string()) })),
    terminated: v.optional(
        v.object({
            reason: v.optional(v.string()),
            message: v.optional(v.string()),
            exitCode: v.optional(v.number()),
            startedAt: v.nullish(v.string()),
            finishedAt: v.nullish(v.string()),
        }),
    ),
});

const containerStatusSchema = v.object({
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    imageID: v.optional(v.string()),
    ready: v.optional(v.boolean()),
    restartCount: v.optional(v.number()),
    state: v.optional(containerStateSchema, {}),
    lastState: v.optional(containerStateSchema),
});

const quantitiesSchema = v.optional(v.record(v.string(), v.string()));

// Env and volume details are left out: they can hold values `describePod` must not show.
const resourcesSchema = v.optional(
    v.object({ requests: quantitiesSchema, limits: quantitiesSchema }),
);

const podSchema = v.object({
    metadata: v.object({
        name: v.string(),
        uid: v.string(),
        namespace: v.optional(v.string()),
        labels: v.optional(v.record(v.string(), v.string())),
        deletionTimestamp: v.optional(v.string()),
        ownerReferences: v.optional(v.array(v.object({ kind: v.string() }))),
    }),
    spec: v.optional(
        v.object({
            nodeName: v.optional(v.string()),
            containers: v.array(
                v.object({
                    name: v.string(),
                    image: v.optional(v.string()),
                    ports: v.optional(
                        v.array(
                            v.object({
                                containerPort: v.number(),
                                protocol: v.optional(v.string()),
                            }),
                        ),
                    ),
                    resources: resourcesSchema,
                }),
            ),
            initContainers: v.optional(
                v.array(
                    v.object({
                        restartPolicy: v.optional(v.string()),
                        resources: resourcesSchema,
                    }),
                ),
            ),
            overhead: quantitiesSchema,
            resources: resourcesSchema,
        }),
        { containers: [] },
    ),
    status: v.optional(
        v.object({
            phase: v.optional(v.string()),
            reason: v.optional(v.string()),
            message: v.optional(v.string()),
            podIP: v.optional(v.string()),
            hostIP: v.optional(v.string()),
            startTime: v.optional(v.string()),
            qosClass: v.optional(v.string()),
            conditions: v.optional(
                v.array(
                    v.object({
                        type: v.string(),
                        status: v.string(),
                        reason: v.optional(v.string()),
                        message: v.optional(v.string()),
                    }),
                ),
                [],
            ),
            containerStatuses: v.optional(v.array(containerStatusSchema), []),
            initContainerStatuses: v.optional(v.array(containerStatusSchema)),
        }),
        {},
    ),
});

export const podListSchema = v.object({
    metadata: v.optional(
        v.object({ resourceVersion: v.optional(v.string()), continue: v.optional(v.string()) }),
        {},
    ),
    items: v.array(podSchema),
});

export type Pod = v.InferOutput<typeof podSchema>;

function podsPath(namespace: string, resourceIds: string[]) {
    const selector = encodeURIComponent(`${RESOURCE_LABEL} in (${resourceIds.join(",")})`);

    return `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods?labelSelector=${selector}`;
}

/** The pods the resources run, and the list's `resourceVersion` to watch them from. */
export async function listResourcePods(
    client: KubernetesClient,
    namespace: string,
    resourceIds: string[],
    signal?: AbortSignal,
) {
    if (resourceIds.length === 0) return { items: [], resourceVersion: undefined };

    const { metadata, items } = await client.json(
        podListSchema,
        "GET",
        podsPath(namespace, resourceIds),
        { signal },
    );

    return { items, resourceVersion: metadata.resourceVersion };
}

/** The pods the resources run, from one list call. */
export async function resourcePods(
    client: KubernetesClient,
    namespace: string,
    resourceIds: string[],
    signal?: AbortSignal,
) {
    return (await listResourcePods(client, namespace, resourceIds, signal)).items;
}

/** A workload's label selector, as Kubernetes objects carry it. */
export type LabelSelector = {
    matchLabels?: Record<string, string>;
    matchExpressions?: { key: string; operator: string; values?: string[] }[];
};

/**
 * `selector` as the API's `labelSelector` query writes it, or null when it picks no pod: an empty
 * selector, an operator Kubernetes doesn't have, or `In` and `NotIn` without values.
 */
export function labelSelectorQuery(selector: LabelSelector) {
    const terms = Object.entries(selector.matchLabels ?? {}).map(
        ([key, value]) => `${key}=${value}`,
    );

    for (const { key, operator, values = [] } of selector.matchExpressions ?? []) {
        if (operator === "Exists") terms.push(key);
        else if (operator === "DoesNotExist") terms.push(`!${key}`);
        else if (operator === "In" && values.length > 0)
            terms.push(`${key} in (${values.join(",")})`);
        else if (operator === "NotIn" && values.length > 0)
            terms.push(`${key} notin (${values.join(",")})`);
        else return null;
    }

    return terms.length > 0 ? terms.join(",") : null;
}

/** The pods in `namespace` that a workload's `selector` picks, by its labels and its expressions. */
export async function selectedPods(
    client: KubernetesClient,
    namespace: string,
    selector: LabelSelector,
    signal?: AbortSignal,
) {
    const query = labelSelectorQuery(selector);

    if (!query) return [];

    const { items } = await client.json(
        podListSchema,
        "GET",
        `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods?labelSelector=${encodeURIComponent(query)}`,
        { signal },
    );

    return items;
}

const watchEventSchema = v.object({
    type: v.string(),
    // An ERROR's object is a Status.
    object: v.looseObject({ code: v.optional(v.number()), message: v.optional(v.string()) }),
});

type PodEvent = { type: "ADDED" | "MODIFIED" | "DELETED"; pod: Pod };

/**
 * Changes to the resources' pods after `resourceVersion`, until the API server closes the watch
 * (it times watches out) or the list is too old to watch from (410 Gone); either way, list again.
 */
export async function* watchResourcePods(
    client: KubernetesClient,
    namespace: string,
    resourceIds: string[],
    resourceVersion: string | undefined,
    signal?: AbortSignal,
): AsyncGenerator<PodEvent> {
    if (resourceIds.length === 0) return;

    const query = new URLSearchParams({ watch: "1", allowWatchBookmarks: "true" });

    if (resourceVersion) query.set("resourceVersion", resourceVersion);

    const response = await client
        .request("GET", `${podsPath(namespace, resourceIds)}&${query}`, { signal, streaming: true })
        .catch((error: Error) => {
            if (error instanceof KubernetesApiError && error.status === 410) return null;

            throw error;
        });

    if (!response) return;

    for await (const line of bodyLines(response, signal)) {
        if (!line) continue;

        let event: v.InferOutput<typeof watchEventSchema>;

        try {
            event = v.parse(watchEventSchema, JSON.parse(line));
        } catch (error) {
            // A truncated final line when the API server closes the watch ends cleanly; caller re-lists.
            if (error instanceof SyntaxError) return;

            throw error;
        }

        // An ERROR ends the watch, usually a 410 Gone sent inside the stream.
        if (event.type === "ERROR") {
            const { code = 500, message = "The pod watch failed." } = event.object;

            if (code === 410) return;

            throw new KubernetesApiError(code, message);
        }

        if (event.type === "ADDED" || event.type === "MODIFIED" || event.type === "DELETED")
            yield { type: event.type, pod: v.parse(podSchema, event.object) };
    }
}

/**
 * The workload whose pod this is, by its workload label, or for pods from before the label (and
 * bare Jobs' pods) by name, as `workloadOf` reads it.
 */
export function podWorkload(pod: Pod, workloads: string[]) {
    return pod.metadata.labels?.[WORKLOAD_LABEL] ?? workloadOf(pod.metadata.name, workloads);
}

/** The workload whose pod this is, by the `<workload>-` prefix controllers name pods with. */
export function workloadOf(pod: string, workloads: string[]) {
    // shortcut: matched by name, not ownerReferences; read owners if names ever mislead.
    const owner = workloads
        .filter((name) => pod.startsWith(`${name}-`))
        .toSorted((a, b) => b.length - a.length)[0];

    return owner ?? pod;
}

/** The workloads and CronJobs in `spec`, whose names prefix the names of their pods. */
export function workloadNames(spec: string) {
    return parseManifests(spec).flatMap((object) =>
        WORKLOAD_KINDS.has(object.kind) || object.kind === "CronJob" ? [object.metadata.name] : [],
    );
}

/**
 * `workloadNames` and then bare Jobs (pods `<job>-<hash>`), whose stored logs outlive their pods.
 * Only logs list Jobs: the terminal's default workload is the first of `workloadNames`.
 */
export function logWorkloadNames(spec: string) {
    const jobs = parseManifests(spec).flatMap((object) =>
        object.kind === "Job" ? [object.metadata.name] : [],
    );

    return [...workloadNames(spec), ...jobs];
}

/**
 * A running pod of `workload` that isn't shutting down, among the resource's own pods (by its
 * label), so a name in someone else's manifests can't reach another resource's containers.
 */
export async function runningPod(
    client: KubernetesClient,
    namespace: string,
    resourceId: string,
    workloads: string[],
    workload: string,
    signal?: AbortSignal,
) {
    const pods = await resourcePods(client, namespace, [resourceId], signal);

    return execPod(pods, workloads, workload);
}

// The container exec uses: the first, as the terminal and Tables pick it.
const execContainer = (pod: Pod) =>
    pod.status.containerStatuses.find(({ name }) => name === pod.spec.containers[0]?.name);

/**
 * The pod of `workload` to exec in: one whose container is running and ready, else just running.
 * A Running pod whose container crash-loops refuses an exec, so it never counts.
 */
export function execPod(pods: Pod[], workloads: string[], workload: string) {
    const running = pods.filter(
        (pod) =>
            pod.status.phase === "Running" &&
            !pod.metadata.deletionTimestamp &&
            podWorkload(pod, workloads) === workload &&
            execContainer(pod)?.state.running !== undefined,
    );

    return running.find((pod) => execContainer(pod)?.ready) ?? running[0];
}

/** Waiting reasons of a container that is still starting normally. */
export const STARTING = new Set(["ContainerCreating", "PodInitializing"]);

const describe = (pod: Pod, reason: string, message?: string) =>
    `${pod.metadata.name}: ${reason}${message ? ` (${message})` : ""}`;

/** Init containers that crashed or can't start; one running or done is fine. */
export function initProblems(pod: Pod) {
    return (pod.status.initContainerStatuses ?? []).flatMap(
        ({ state: { waiting, terminated } }) => {
            if (waiting?.reason && !STARTING.has(waiting.reason))
                return [describe(pod, waiting.reason, waiting.message)];

            if (terminated && terminated.exitCode !== 0)
                return [
                    describe(
                        pod,
                        terminated.reason ?? `Exit code ${terminated.exitCode}`,
                        terminated.message,
                    ),
                ];

            return [];
        },
    );
}

/**
 * Why pods aren't running, e.g. `web-7d9f: ImagePullBackOff (...)` or a pod no node can take,
 * for failure logs. A failing init container comes first: it is what keeps the others waiting.
 */
export function podProblems(pods: Pod[]) {
    return pods.flatMap((pod) => [
        ...initProblems(pod),
        ...pod.status.conditions.flatMap((condition) =>
            condition.type === "PodScheduled" && condition.status === "False"
                ? [describe(pod, condition.reason ?? "Unschedulable", condition.message)]
                : [],
        ),
        ...pod.status.containerStatuses.flatMap(({ state }) =>
            state.waiting?.reason
                ? [describe(pod, state.waiting.reason, state.waiting.message)]
                : [],
        ),
    ]);
}

type ContainerState = v.InferOutput<typeof containerStateSchema>;

/**
 * A pod as `kubectl describe pod` prints it, minus events (the ServiceAccount can't read them) and
 * container env and mounts (they can hold secrets). Without `values`, also minus what may repeat an
 * env value: images, labels and messages.
 */
export function describePod(pod: Pod, values = true) {
    const lines: string[] = [];

    const field = (label: string, value: string | number | null | undefined, indent = 0) => {
        if (value === undefined || value === null || value === "") return;
        lines.push(`${" ".repeat(indent)}${`${label}:`.padEnd(20 - indent)}${value}`);
    };

    const state = (label: string, value: ContainerState | undefined, indent: number) => {
        if (value?.running) {
            field(label, "Running", indent);
            field("Started", value.running.startedAt, indent + 2);
        } else if (value?.terminated) {
            field(label, "Terminated", indent);
            field("Reason", value.terminated.reason, indent + 2);

            if (values) field("Message", value.terminated.message, indent + 2);

            field("Exit Code", value.terminated.exitCode, indent + 2);
            field("Started", value.terminated.startedAt, indent + 2);
            field("Finished", value.terminated.finishedAt, indent + 2);
        } else if (value?.waiting) {
            field(label, "Waiting", indent);
            field("Reason", value.waiting.reason, indent + 2);

            if (values) field("Message", value.waiting.message, indent + 2);
        }
    };

    const { metadata, spec, status } = pod;

    field("Name", metadata.name);
    field("Namespace", metadata.namespace);
    field("Node", spec.nodeName && `${spec.nodeName}${status.hostIP ? `/${status.hostIP}` : ""}`);
    field("Start Time", status.startTime);
    // One label per line, aligned under the first, like kubectl.
    field(
        "Labels",
        Object.entries((values && metadata.labels) || {})
            .map(([key, value]) => `${key}=${value}`)
            .join(`\n${" ".repeat(20)}`),
    );
    field("Status", status.phase);
    field("Reason", status.reason);

    if (values) field("Message", status.message);

    field("IP", status.podIP);
    lines.push("Containers:");

    for (const container of spec.containers) {
        const containerStatus = status.containerStatuses.find(
            (item) => item.name === container.name,
        );

        lines.push(`  ${container.name}:`);

        if (values) {
            field("Image", container.image, 4);
            field("Image ID", containerStatus?.imageID, 4);
        }

        field(
            "Ports",
            container.ports
                ?.map((port) => `${port.containerPort}/${port.protocol ?? "TCP"}`)
                .join(", "),
            4,
        );
        state("State", containerStatus?.state, 4);
        state("Last State", containerStatus?.lastState, 4);
        field("Ready", containerStatus && (containerStatus.ready ? "True" : "False"), 4);
        field("Restart Count", containerStatus?.restartCount, 4);

        for (const kind of ["limits", "requests"] as const) {
            const quantities = Object.entries(container.resources?.[kind] ?? {});

            if (quantities.length === 0) continue;

            lines.push(`    ${kind[0]!.toUpperCase()}${kind.slice(1)}:`);

            for (const [name, quantity] of quantities) field(name, quantity, 6);
        }
    }

    if (status.conditions.length > 0) {
        const width = Math.max(4, ...status.conditions.map((condition) => condition.type.length));

        lines.push("Conditions:", `  ${"Type".padEnd(width)}  Status`);

        for (const condition of status.conditions)
            lines.push(`  ${condition.type.padEnd(width)}  ${condition.status}`);
    }

    field("QoS Class", status.qosClass);

    return lines.join("\n");
}

export type PodLogOptions = {
    container?: string;
    /** Keep the stream open for new lines; pass a `signal` to stop it. */
    follow?: boolean;
    tailLines?: number;
    /** Only lines from this RFC 3339 time on, such as a pod's start. */
    sinceTime?: string;
    /** Prefix each line with its RFC 3339 time and a space. */
    timestamps?: boolean;
    signal?: AbortSignal;
};

/** A pod's log, line by line, from `pods/log` (plain chunked HTTP, no websocket). */
export async function* podLogLines(
    client: KubernetesClient,
    namespace: string,
    pod: string,
    options: PodLogOptions = {},
) {
    const query = new URLSearchParams();

    if (options.container) query.set("container", options.container);

    if (options.follow) query.set("follow", "true");

    if (options.tailLines !== undefined) query.set("tailLines", String(options.tailLines));

    if (options.sinceTime) query.set("sinceTime", options.sinceTime);

    if (options.timestamps) query.set("timestamps", "true");

    const response = await client.request(
        "GET",
        `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/log?${query}`,
        { signal: options.signal, streaming: options.follow },
    );

    yield* bodyLines(response, options.signal);
}

/** A streamed response body, line by line, aborting promptly when `signal` fires. */
async function* bodyLines(
    response: Awaited<ReturnType<KubernetesClient["request"]>>,
    signal?: AbortSignal,
) {
    if (!response.body) return;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";

    const onAbort = () => {
        void reader.cancel().catch(() => {});
    };

    if (signal) {
        if (signal.aborted) {
            onAbort();
            throw signal.reason;
        }

        signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
        while (true) {
            const { done, value } = await reader.read();

            if (signal?.aborted) throw signal.reason;

            if (done) break;

            const lines = (pending + decoder.decode(value, { stream: true })).split("\n");

            pending = lines.pop() ?? "";
            yield* lines;
        }

        pending += decoder.decode();

        if (pending) yield pending;
    } finally {
        signal?.removeEventListener("abort", onAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}
