import * as v from "valibot";
import type { KubernetesClient } from "./client";
import { RESOURCE_LABEL } from "./manifests";

// Ingresses, for clusters with an Ingress controller and no Gateway a project can use. Clowder
// installs no controller: it lists the IngressClasses the cluster has and reads the address the
// controller publishes on each Ingress.

const NETWORKING_API = "/apis/networking.k8s.io/v1";

export const ingressClassSchema = v.object({
    metadata: v.object({
        name: v.string(),
        annotations: v.optional(v.record(v.string(), v.string()), {}),
    }),
    spec: v.optional(v.object({ controller: v.optional(v.string(), "") }), { controller: "" }),
});

export const ingressSchema = v.object({
    metadata: v.object({ name: v.string() }),
    spec: v.optional(
        v.object({
            rules: v.optional(v.array(v.object({ host: v.optional(v.string()) })), []),
        }),
        { rules: [] },
    ),
    status: v.optional(
        v.object({
            loadBalancer: v.optional(
                v.object({
                    ingress: v.optional(
                        v.array(
                            v.object({
                                ip: v.optional(v.string()),
                                hostname: v.optional(v.string()),
                            }),
                        ),
                        [],
                    ),
                }),
                { ingress: [] },
            ),
        }),
        { loadBalancer: { ingress: [] } },
    ),
});

/** An IngressClass's name, controller and whether Ingresses without a class get it. */
export function ingressClassInfo(object: v.InferOutput<typeof ingressClassSchema>) {
    return {
        name: object.metadata.name,
        controller: object.spec.controller,
        isDefault:
            object.metadata.annotations["ingressclass.kubernetes.io/is-default-class"] === "true",
    };
}

/** Every IngressClass on the cluster; k3s ships `traefik`, marked as the default. */
export async function ingressClasses(client: KubernetesClient, signal?: AbortSignal) {
    const { items } = await client.json(
        v.object({ items: v.array(ingressClassSchema) }),
        "GET",
        `${NETWORKING_API}/ingressclasses`,
        { signal },
    );

    return items.map(ingressClassInfo);
}

/** An Ingress's hosts and the address its controller published, null until it publishes one. */
export function ingressState(ingress: v.InferOutput<typeof ingressSchema>) {
    const [address] = ingress.status.loadBalancer.ingress;

    return {
        name: ingress.metadata.name,
        hostnames: ingress.spec.rules.flatMap((rule) => (rule.host ? [rule.host] : [])),
        address: address?.ip ?? address?.hostname ?? null,
    };
}

/** The state of each Ingress Clowder applied for a resource. */
export async function resourceIngresses(
    client: KubernetesClient,
    namespace: string,
    resourceId: string,
    signal?: AbortSignal,
) {
    const selector = encodeURIComponent(`${RESOURCE_LABEL}=${resourceId}`);

    const { items } = await client.json(
        v.object({ items: v.array(ingressSchema) }),
        "GET",
        `${NETWORKING_API}/namespaces/${namespace}/ingresses?labelSelector=${selector}`,
        { signal },
    );

    return items.map(ingressState);
}
