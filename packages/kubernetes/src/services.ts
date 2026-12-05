import * as v from "valibot";
import { parseManifests, WORKLOAD_KINDS } from "./manifests";

const labelsSchema = v.record(v.string(), v.string());

const workloadSchema = v.object({
    spec: v.object({
        // DaemonSets and Jobs have none, and Kubernetes reads null as unset: one replica. Display
        // only, so a bad value must not drop the workload.
        replicas: v.fallback(v.nullish(v.number(), 1), 1),
        template: v.object({
            metadata: v.optional(v.object({ labels: v.optional(labelsSchema) })),
            spec: v.object({ containers: v.array(v.object({ image: v.optional(v.string()) })) }),
        }),
    }),
});

const kubernetesServiceSchema = v.object({
    spec: v.optional(v.object({ selector: v.optional(labelsSchema) })),
});

const routeSchema = v.object({
    spec: v.optional(
        v.object({
            hostnames: v.optional(v.array(v.string())),
            rules: v.optional(
                v.array(
                    v.object({
                        backendRefs: v.optional(
                            v.array(v.object({ name: v.string(), kind: v.optional(v.string()) })),
                        ),
                    }),
                ),
            ),
        }),
    ),
});

const ingressBackendSchema = v.object({ service: v.optional(v.object({ name: v.string() })) });

const ingressSchema = v.object({
    spec: v.optional(
        v.object({
            defaultBackend: v.optional(ingressBackendSchema),
            rules: v.optional(
                v.array(
                    v.object({
                        host: v.optional(v.string()),
                        http: v.optional(
                            v.object({
                                paths: v.array(
                                    v.object({
                                        path: v.optional(v.string()),
                                        pathType: v.optional(v.string()),
                                        backend: ingressBackendSchema,
                                    }),
                                ),
                            }),
                        ),
                    }),
                ),
            ),
        }),
    ),
});

/**
 * The workloads of Kubernetes manifests as canvas services: the first container's image, the
 * hostnames of HTTPRoutes and Ingresses whose backends are Services selecting it, and the first
 * such Service's DNS name in `namespace`. Throws on manifests Clowder can't deploy.
 */
export function manifestServices(spec: string, namespace: string) {
    const objects = parseManifests(spec);

    const services = objects.flatMap((object) => {
        const parsed =
            object.kind === "Service" ? v.safeParse(kubernetesServiceSchema, object) : null;

        const selector = parsed?.success ? Object.entries(parsed.output.spec?.selector ?? {}) : [];

        // A Service without a selector routes to nothing Clowder can draw.
        return selector.length ? [{ name: object.metadata.name, selector }] : [];
    });

    const routes = objects.flatMap((object) => {
        const parsed = object.kind === "HTTPRoute" ? v.safeParse(routeSchema, object) : null;

        if (!parsed?.success) return [];

        const backends = (parsed.output.spec?.rules ?? []).flatMap((rule) =>
            (rule.backendRefs ?? []).flatMap((ref) =>
                (ref.kind ?? "Service") === "Service" ? [ref.name] : [],
            ),
        );

        return [{ hostnames: parsed.output.spec?.hostnames ?? [], backends }];
    });

    // Each Ingress rule is a route for its host; the default backend serves the hosts whose
    // paths leave something unmatched, so not those with a `/` Prefix catch-all.
    const ingressRoutes = objects.flatMap((object) => {
        const parsed = object.kind === "Ingress" ? v.safeParse(ingressSchema, object) : null;

        if (!parsed?.success) return [];

        const { defaultBackend, rules = [] } = parsed.output.spec ?? {};

        // A host can have several rules; any one with a catch-all keeps it from the default backend.
        const caught = new Set(
            rules.flatMap((rule) =>
                rule.http?.paths.some(({ path, pathType }) => path === "/" && pathType === "Prefix")
                    ? [rule.host]
                    : [],
            ),
        );

        const hosts = rules.flatMap((rule) =>
            rule.host && !caught.has(rule.host) ? [rule.host] : [],
        );

        const fallback = defaultBackend?.service
            ? [{ hostnames: hosts, backends: [defaultBackend.service.name] }]
            : [];

        return [
            ...fallback,
            ...rules.map((rule) => ({
                hostnames: rule.host ? [rule.host] : [],
                backends: (rule.http?.paths ?? []).flatMap((path) =>
                    path.backend.service ? [path.backend.service.name] : [],
                ),
            })),
        ];
    });

    return objects.flatMap((object) => {
        const parsed = WORKLOAD_KINDS.has(object.kind) ? v.safeParse(workloadSchema, object) : null;

        if (!parsed?.success) return [];

        const { template } = parsed.output.spec;
        const labels = template.metadata?.labels ?? {};

        const selecting = services.flatMap((service) =>
            service.selector.every(([key, value]) => labels[key] === value) ? [service.name] : [],
        );

        const domains = [...routes, ...ingressRoutes].flatMap((route) =>
            route.backends.some((name) => selecting.includes(name)) ? route.hostnames : [],
        );

        return [
            {
                name: object.metadata.name,
                image: template.spec.containers[0]?.image,
                replicas: parsed.output.spec.replicas,
                domains: [...new Set(domains)],
                internalHostname: selecting[0]
                    ? `${selecting[0]}.${namespace}.svc.cluster.local`
                    : null,
            },
        ];
    });
}
