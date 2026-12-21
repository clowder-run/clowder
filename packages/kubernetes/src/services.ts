import * as v from "valibot";
import { parseManifests, WORKLOAD_KINDS, type KubernetesObject } from "./manifests";

const labelsSchema = v.record(v.string(), v.string());

const templateSchema = v.object({
    metadata: v.optional(v.object({ labels: v.optional(labelsSchema) })),
    spec: v.object({ containers: v.array(v.object({ image: v.optional(v.string()) })) }),
});

const workloadSchema = v.object({
    spec: v.object({
        // DaemonSets and Jobs have none, and Kubernetes reads null as unset: one replica. Display
        // only, so a bad value must not drop the workload.
        replicas: v.fallback(v.nullish(v.number(), 1), 1),
        template: templateSchema,
    }),
});

const cronJobSchema = v.object({
    spec: v.object({ jobTemplate: v.object({ spec: v.object({ template: templateSchema }) }) }),
});

/**
 * A workload's pod template and replicas, or null for an object that isn't one. A CronJob counts
 * only with `cronJobs`, as one replica: its pods come from its job template, a run at a time.
 */
function podTemplate(object: KubernetesObject, cronJobs: boolean) {
    if (WORKLOAD_KINDS.has(object.kind)) {
        const parsed = v.safeParse(workloadSchema, object);

        return parsed.success ? parsed.output.spec : null;
    }

    if (cronJobs && object.kind === "CronJob") {
        const parsed = v.safeParse(cronJobSchema, object);

        return parsed.success
            ? { template: parsed.output.spec.jobTemplate.spec.template, replicas: 1 }
            : null;
    }

    return null;
}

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
 * such Service's DNS name in `namespace`. CronJobs are services only with `cronJobs`, which an
 * imported CronJob's snapshot needs: it is the card's one workload. Throws on manifests Clowder
 * can't deploy.
 */
export function manifestServices(
    spec: string,
    namespace: string,
    { cronJobs = false }: { cronJobs?: boolean } = {},
) {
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
        const pod = podTemplate(object, cronJobs);

        if (!pod) return [];

        const { template, replicas } = pod;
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
                replicas,
                domains: [...new Set(domains)],
                internalHostname: selecting[0]
                    ? `${selecting[0]}.${namespace}.svc.cluster.local`
                    : null,
            },
        ];
    });
}
