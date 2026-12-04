import * as v from "valibot";
import { KubernetesApiError, type KubernetesClient } from "./client";
import { MANAGED_BY_LABEL, RESOURCE_LABEL } from "./manifests";

// Gateways HTTPRoutes attach to, and whether they did. Clowder installs no Gateway controller:
// it lists the ones the cluster has and reads what their controller wrote on each route.

const GATEWAY_API = "/apis/gateway.networking.k8s.io/v1";

const labelsSchema = v.optional(v.record(v.string(), v.string()), {});

const selectorSchema = v.object({
    matchLabels: labelsSchema,
    matchExpressions: v.optional(
        v.array(
            v.object({
                key: v.string(),
                operator: v.string(),
                values: v.optional(v.array(v.string()), []),
            }),
        ),
        [],
    ),
});

const listenerSchema = v.object({
    name: v.string(),
    protocol: v.string(),
    port: v.number(),
    hostname: v.optional(v.string()),
    allowedRoutes: v.optional(
        v.object({
            namespaces: v.optional(
                v.object({
                    from: v.optional(v.string(), "Same"),
                    selector: v.optional(selectorSchema),
                }),
                { from: "Same" },
            ),
            kinds: v.optional(
                v.array(v.object({ group: v.optional(v.string()), kind: v.string() })),
                [],
            ),
        }),
        { namespaces: { from: "Same" }, kinds: [] },
    ),
});

export const gatewaySchema = v.object({
    metadata: v.object({ name: v.string(), namespace: v.string() }),
    spec: v.object({ listeners: v.optional(v.array(listenerSchema), []) }),
    status: v.optional(
        v.object({
            addresses: v.optional(
                v.array(v.object({ type: v.optional(v.string(), "IPAddress"), value: v.string() })),
                [],
            ),
        }),
        { addresses: [] },
    ),
});

const gatewayListSchema = v.object({ items: v.array(gatewaySchema) });

const conditionSchema = v.object({
    type: v.string(),
    status: v.string(),
    reason: v.optional(v.string()),
    message: v.optional(v.string()),
    observedGeneration: v.optional(v.number(), 0),
});

const parentRefSchema = v.object({
    name: v.string(),
    namespace: v.optional(v.string()),
    sectionName: v.optional(v.string()),
});

export const routeSchema = v.object({
    metadata: v.object({
        name: v.string(),
        namespace: v.string(),
        generation: v.optional(v.number(), 0),
    }),
    spec: v.object({ parentRefs: v.optional(v.array(parentRefSchema), []) }),
    status: v.optional(
        v.object({
            parents: v.optional(
                v.array(
                    v.object({
                        parentRef: parentRefSchema,
                        conditions: v.optional(v.array(conditionSchema), []),
                    }),
                ),
                [],
            ),
        }),
        { parents: [] },
    ),
});

const routeListSchema = v.object({ items: v.array(routeSchema) });

const namespaceSchema = v.object({ metadata: v.object({ labels: labelsSchema }) });

export type Gateway = v.InferOutput<typeof gatewaySchema>;

export type GatewayRoute = v.InferOutput<typeof routeSchema>;

/** Every Gateway on the cluster, in all namespaces. */
export async function listGateways(client: KubernetesClient, signal?: AbortSignal) {
    const { items } = await client.json(gatewayListSchema, "GET", `${GATEWAY_API}/gateways`, {
        signal,
    });

    return items;
}

/** A namespace's labels; for one not created yet, the labels Clowder will create it with. */
export async function namespaceLabels(
    client: KubernetesClient,
    namespace: string,
    signal?: AbortSignal,
) {
    try {
        const { metadata } = await client.json(
            namespaceSchema,
            "GET",
            `/api/v1/namespaces/${namespace}`,
            { signal },
        );

        return metadata.labels;
    } catch (error) {
        if (!(error instanceof KubernetesApiError && error.status === 404)) throw error;

        return { "kubernetes.io/metadata.name": namespace, [MANAGED_BY_LABEL]: "clowder" };
    }
}

function selects(selector: v.InferOutput<typeof selectorSchema>, labels: Record<string, string>) {
    return (
        Object.entries(selector.matchLabels).every(([key, value]) => labels[key] === value) &&
        selector.matchExpressions.every(({ key, operator, values }) => {
            const value = labels[key];

            if (operator === "In") return value !== undefined && values.includes(value);

            if (operator === "NotIn") return value === undefined || !values.includes(value);

            if (operator === "Exists") return value !== undefined;

            return operator === "DoesNotExist" && value === undefined;
        })
    );
}

/**
 * The Gateway's listeners that take HTTPRoutes from `namespace`, whose labels are `labels`.
 * Listeners only take routes from their own namespace unless they say otherwise, and only HTTP
 * and HTTPS listeners take HTTPRoutes unless they list the kinds they take.
 */
export function admittingListeners(
    gateway: Gateway,
    namespace: string,
    labels: Record<string, string>,
) {
    return gateway.spec.listeners.filter(({ protocol, allowedRoutes }) => {
        const { from, selector } = allowedRoutes.namespaces;

        const kind = allowedRoutes.kinds.length
            ? allowedRoutes.kinds.some(
                  (entry) =>
                      entry.kind === "HTTPRoute" &&
                      (entry.group ?? "gateway.networking.k8s.io") === "gateway.networking.k8s.io",
              )
            : protocol === "HTTP" || protocol === "HTTPS";

        const allowed =
            from === "All" ||
            (from === "Same" && gateway.metadata.namespace === namespace) ||
            (from === "Selector" && selector !== undefined && selects(selector, labels));

        return kind && allowed;
    });
}

/**
 * What the Gateways' controllers report on a route's current generation: `problems` for each
 * parent that rejected it or can't resolve its backends, and `waiting`, the parents that haven't
 * said whether they accept it and, once accepted, whether its backends resolve. A controller only
 * reports on Gateways it runs, so a parent that stays waiting usually names a Gateway that doesn't
 * exist.
 */
export function routeState(route: GatewayRoute) {
    const { name, namespace, generation } = route.metadata;
    const problems: string[] = [];
    const waiting: string[] = [];

    for (const ref of route.spec.parentRefs) {
        const gateway = `${ref.namespace ?? namespace}/${ref.name}`;

        const conditions = route.status.parents.flatMap(({ parentRef, conditions }) =>
            parentRef.name === ref.name &&
            (parentRef.namespace ?? namespace) === (ref.namespace ?? namespace) &&
            parentRef.sectionName === ref.sectionName
                ? conditions
                : [],
        );

        // A condition from an older generation says nothing about the route as it is now.
        const current = (type: string) =>
            conditions.find(
                (condition) =>
                    condition.type === type && condition.observedGeneration >= generation,
            );

        const accepted = current("Accepted");
        const resolved = current("ResolvedRefs");

        for (const condition of [accepted, resolved])
            if (condition?.status === "False")
                problems.push(
                    `${condition.type === "Accepted" ? "isn't accepted by" : "has backends that don't resolve on"} ${gateway}: ${condition.message || condition.reason || "no reason given"}`,
                );

        // A rejected route's backends don't matter, and a controller that never sets
        // ResolvedRefs has nothing more to say once it accepted the route.
        const resolving = conditions.some((condition) => condition.type === "ResolvedRefs");

        if (!accepted || (accepted.status !== "False" && resolving && !resolved))
            waiting.push(gateway);
    }

    return { name, problems, waiting };
}

/** The state of each HTTPRoute Clowder applied for a resource. */
export async function resourceRoutes(
    client: KubernetesClient,
    namespace: string,
    resourceId: string,
    signal?: AbortSignal,
) {
    const selector = encodeURIComponent(`${RESOURCE_LABEL}=${resourceId}`);

    try {
        const { items } = await client.json(
            routeListSchema,
            "GET",
            `${GATEWAY_API}/namespaces/${namespace}/httproutes?labelSelector=${selector}`,
            { signal },
        );

        return items.map(routeState);
    } catch (error) {
        // No Gateway API, so no routes.
        if (error instanceof KubernetesApiError && error.status === 404) return [];

        throw error;
    }
}
