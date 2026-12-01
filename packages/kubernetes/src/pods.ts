import * as v from "valibot";
import type { KubernetesClient } from "./client";
import { RESOURCE_LABEL } from "./manifests";

const podListSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({ name: v.string() }),
            spec: v.optional(v.object({ containers: v.array(v.object({ name: v.string() })) }), {
                containers: [],
            }),
            status: v.optional(
                v.object({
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
                    containerStatuses: v.optional(
                        v.array(
                            v.object({
                                state: v.optional(
                                    v.object({
                                        waiting: v.optional(
                                            v.object({
                                                reason: v.optional(v.string()),
                                                message: v.optional(v.string()),
                                            }),
                                        ),
                                    }),
                                    {},
                                ),
                            }),
                        ),
                        [],
                    ),
                }),
                {},
            ),
        }),
    ),
});

export type Pod = v.InferOutput<typeof podListSchema>["items"][number];

/** The pods a resource runs. */
export async function resourcePods(
    client: KubernetesClient,
    namespace: string,
    resourceId: string,
    signal?: AbortSignal,
) {
    const selector = encodeURIComponent(`${RESOURCE_LABEL}=${resourceId}`);

    const { items } = await client.json(
        podListSchema,
        "GET",
        `/api/v1/namespaces/${namespace}/pods?labelSelector=${selector}`,
        { signal },
    );

    return items;
}

/**
 * Why pods aren't running, e.g. `web-7d9f: ImagePullBackOff (...)` or a pod no node can take,
 * for failure logs.
 */
export function podProblems(pods: Pod[]) {
    const describe = (pod: Pod, reason: string, message?: string) =>
        `${pod.metadata.name}: ${reason}${message ? ` (${message})` : ""}`;

    return pods.flatMap((pod) => [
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

export type PodLogOptions = {
    container?: string;
    /** Keep the stream open for new lines; pass a `signal` to stop it. */
    follow?: boolean;
    tailLines?: number;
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

    if (options.timestamps) query.set("timestamps", "true");

    const response = await client.request(
        "GET",
        `/api/v1/namespaces/${namespace}/pods/${encodeURIComponent(pod)}/log?${query}`,
        { signal: options.signal },
    );

    if (!response.body) return;

    const decoder = new TextDecoder();
    let pending = "";

    for await (const chunk of response.body) {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");

        pending = lines.pop() ?? "";
        yield* lines;
    }

    if (pending) yield pending;
}
