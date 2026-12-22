import * as v from "valibot";
import YAML from "yaml";
import { KubernetesApiError, type KubernetesClient } from "./client";
import { parseManifests, RESOURCE_LABEL, type KubernetesObject } from "./manifests";
import { selectedPods } from "./pods";
import { podContainers, workloadPlaceholder, type RuntimeContainer } from "./runtime";

/** A kind of workload Clowder can show without deploying it. */
export type WorkloadKind = "Deployment" | "StatefulSet" | "DaemonSet" | "CronJob";

/** Each kind Clowder can import, and where the API server serves it. */
type ImportableKind = { kind: WorkloadKind; apiVersion: string; plural: string };

export const IMPORTABLE_KINDS: ImportableKind[] = [
    { kind: "Deployment", apiVersion: "apps/v1", plural: "deployments" },
    { kind: "StatefulSet", apiVersion: "apps/v1", plural: "statefulsets" },
    { kind: "DaemonSet", apiVersion: "apps/v1", plural: "daemonsets" },
    { kind: "CronJob", apiVersion: "batch/v1", plural: "cronjobs" },
];

// The cluster's own namespaces and Clowder's: nothing a project runs.
const SYSTEM_NAMESPACES = new Set([
    "kube-system",
    "kube-public",
    "kube-node-lease",
    "clowder-system",
]);

// Cluster-wide lists come in pages; a cluster with more workloads of one kind is listed this far.
const PAGE_SIZE = 500;

const MAX_PAGES = 20;

const labelsSchema = v.record(v.string(), v.string());

const imagesSchema = v.object({
    spec: v.object({ containers: v.array(v.object({ image: v.optional(v.string()) })) }),
});

const listSchema = v.object({
    metadata: v.optional(v.object({ continue: v.optional(v.string()) }), {}),
    items: v.array(
        v.object({
            metadata: v.object({
                name: v.string(),
                namespace: v.string(),
                labels: v.optional(labelsSchema),
            }),
            spec: v.optional(
                v.object({
                    replicas: v.optional(v.nullable(v.number())),
                    schedule: v.optional(v.string()),
                    template: v.optional(imagesSchema),
                    jobTemplate: v.optional(
                        v.object({ spec: v.object({ template: imagesSchema }) }),
                    ),
                }),
                {},
            ),
            status: v.optional(
                v.object({
                    readyReplicas: v.optional(v.number()),
                    numberReady: v.optional(v.number()),
                    desiredNumberScheduled: v.optional(v.number()),
                }),
                {},
            ),
        }),
    ),
});

/** A workload running in the cluster that Clowder didn't deploy, as the import dialog lists it. */
export type ClusterWorkload = {
    namespace: string;
    kind: WorkloadKind;
    name: string;
    images: string[];
    /** Ready pods and the pods it asks for; null for a CronJob, which runs on a schedule. */
    ready: number | null;
    desired: number | null;
    schedule: string | null;
};

function importableKind(kind: string) {
    const found = IMPORTABLE_KINDS.find((item) => item.kind === kind);

    if (!found) throw new TypeError(`Clowder can't import a ${kind}.`);

    return found;
}

function collectionPath(kind: ImportableKind, namespace?: string) {
    const scope = namespace ? `/namespaces/${encodeURIComponent(namespace)}` : "";

    return `/apis/${kind.apiVersion}${scope}/${kind.plural}`;
}

/**
 * The workloads in every namespace that Clowder didn't deploy: no `clowder.run/resource` label, and
 * outside the cluster's own namespaces and Clowder's. Needs the `workloads` capability.
 */
export async function listClusterWorkloads(client: KubernetesClient, signal?: AbortSignal) {
    const lists = await Promise.all(
        IMPORTABLE_KINDS.map(async (kind) => {
            const workloads: ClusterWorkload[] = [];
            let next: string | undefined;

            for (let page = 0; page < MAX_PAGES; page++) {
                const query = new URLSearchParams({ limit: String(PAGE_SIZE) });

                if (next) query.set("continue", next);

                const { metadata, items } = await client.json(
                    listSchema,
                    "GET",
                    `${collectionPath(kind)}?${query}`,
                    { signal },
                );

                for (const { metadata: object, spec, status } of items) {
                    if (SYSTEM_NAMESPACES.has(object.namespace) || object.labels?.[RESOURCE_LABEL])
                        continue;

                    const template = spec.template ?? spec.jobTemplate?.spec.template;
                    const cronJob = kind.kind === "CronJob";
                    const daemonSet = kind.kind === "DaemonSet";

                    workloads.push({
                        namespace: object.namespace,
                        kind: kind.kind,
                        name: object.name,
                        images: (template?.spec.containers ?? []).flatMap(({ image }) =>
                            image ? [image] : [],
                        ),
                        ready: cronJob
                            ? null
                            : ((daemonSet ? status.numberReady : status.readyReplicas) ?? 0),
                        desired: cronJob
                            ? null
                            : daemonSet
                              ? (status.desiredNumberScheduled ?? 0)
                              : (spec.replicas ?? 1),
                        schedule: spec.schedule ?? null,
                    });
                }

                next = metadata.continue;

                if (!next) break;
            }

            return workloads;
        }),
    );

    return lists
        .flat()
        .sort(
            (a, b) =>
                a.namespace.localeCompare(b.namespace) ||
                a.kind.localeCompare(b.kind) ||
                a.name.localeCompare(b.name),
        );
}

// What a snapshot keeps of a container: what it runs and what it serves. Never its environment,
// command or arguments, which can hold secrets; valibot's `object` drops every key not listed.
const containerSchema = v.object({
    name: v.string(),
    image: v.optional(v.string()),
    ports: v.optional(
        v.array(
            v.object({
                name: v.optional(v.string()),
                containerPort: v.number(),
                protocol: v.optional(v.string()),
            }),
        ),
    ),
    volumeMounts: v.optional(
        v.array(
            v.object({
                name: v.string(),
                mountPath: v.string(),
                subPath: v.optional(v.string()),
                readOnly: v.optional(v.boolean()),
            }),
        ),
    ),
});

const podTemplateSchema = v.object({
    metadata: v.optional(v.object({ labels: v.optional(labelsSchema) }), {}),
    spec: v.object({
        containers: v.array(containerSchema),
        volumes: v.optional(
            v.array(
                v.object({
                    name: v.string(),
                    persistentVolumeClaim: v.optional(v.object({ claimName: v.string() })),
                }),
            ),
        ),
    }),
});

type PodTemplate = v.InferOutput<typeof podTemplateSchema>;

const metadataSchema = v.object({ name: v.string(), namespace: v.string() });

// Both halves of a label selector. The operator stays a string, so a live read never fails on one
// it doesn't know: such a selector picks no pod (`labelSelectorQuery`).
const selectorSchema = v.object({
    matchLabels: v.optional(labelsSchema),
    matchExpressions: v.optional(
        v.array(
            v.object({
                key: v.string(),
                operator: v.string(),
                values: v.optional(v.array(v.string())),
            }),
        ),
    ),
});

const claimTemplateSchema = v.object({
    metadata: v.object({ name: v.string() }),
    spec: v.object({
        accessModes: v.optional(v.array(v.string())),
        storageClassName: v.optional(v.string()),
        resources: v.optional(
            v.object({ requests: v.optional(v.object({ storage: v.optional(v.string()) })) }),
        ),
    }),
});

const workloadSchema = v.variant("kind", [
    v.object({
        apiVersion: v.literal("apps/v1"),
        kind: v.literal("Deployment"),
        metadata: metadataSchema,
        spec: v.object({
            replicas: v.optional(v.number()),
            selector: selectorSchema,
            template: podTemplateSchema,
        }),
    }),
    v.object({
        apiVersion: v.literal("apps/v1"),
        kind: v.literal("StatefulSet"),
        metadata: metadataSchema,
        spec: v.object({
            replicas: v.optional(v.number()),
            serviceName: v.optional(v.string()),
            selector: selectorSchema,
            template: podTemplateSchema,
            volumeClaimTemplates: v.optional(v.array(claimTemplateSchema)),
        }),
    }),
    v.object({
        apiVersion: v.literal("apps/v1"),
        kind: v.literal("DaemonSet"),
        metadata: metadataSchema,
        spec: v.object({ selector: selectorSchema, template: podTemplateSchema }),
    }),
    v.object({
        apiVersion: v.literal("batch/v1"),
        kind: v.literal("CronJob"),
        metadata: metadataSchema,
        spec: v.object({
            schedule: v.string(),
            suspend: v.optional(v.boolean()),
            jobTemplate: v.object({ spec: v.object({ template: podTemplateSchema }) }),
        }),
    }),
]);

type Workload = v.InferOutput<typeof workloadSchema>;

const labelledSchema = v.object({
    metadata: v.object({ labels: v.optional(labelsSchema) }),
});

const serviceListSchema = v.object({
    items: v.array(
        v.object({
            metadata: metadataSchema,
            spec: v.optional(
                v.object({
                    type: v.optional(v.string()),
                    selector: v.optional(labelsSchema),
                    ports: v.optional(
                        v.array(
                            v.object({
                                name: v.optional(v.string()),
                                port: v.number(),
                                targetPort: v.optional(v.union([v.number(), v.string()])),
                                protocol: v.optional(v.string()),
                            }),
                        ),
                    ),
                }),
                {},
            ),
        }),
    ),
});

const ingressBackendSchema = v.object({
    service: v.optional(
        v.object({
            name: v.string(),
            port: v.optional(
                v.object({ number: v.optional(v.number()), name: v.optional(v.string()) }),
            ),
        }),
    ),
});

const ingressListSchema = v.object({
    items: v.array(
        v.object({
            metadata: metadataSchema,
            spec: v.optional(
                v.object({
                    ingressClassName: v.optional(v.string()),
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
                {},
            ),
        }),
    ),
});

const routeListSchema = v.object({
    items: v.array(
        v.object({
            metadata: metadataSchema,
            spec: v.optional(
                v.object({
                    parentRefs: v.optional(
                        v.array(
                            v.object({
                                name: v.string(),
                                namespace: v.optional(v.string()),
                                sectionName: v.optional(v.string()),
                            }),
                        ),
                    ),
                    hostnames: v.optional(v.array(v.string())),
                    rules: v.optional(
                        v.array(
                            v.object({
                                backendRefs: v.optional(
                                    v.array(
                                        v.object({
                                            name: v.string(),
                                            group: v.optional(v.string()),
                                            kind: v.optional(v.string()),
                                            namespace: v.optional(v.string()),
                                            port: v.optional(v.number()),
                                        }),
                                    ),
                                ),
                            }),
                        ),
                    ),
                }),
                {},
            ),
        }),
    ),
});

/**
 * A pod template with only the volumes that are claims, and only the mounts of those and of
 * `claimTemplates`: a StatefulSet's pods mount its claim templates by name, with no pod volume.
 */
function claimsOnly(template: PodTemplate, claimTemplates: string[]): PodTemplate {
    const claims = new Set(
        (template.spec.volumes ?? []).flatMap((volume) =>
            volume.persistentVolumeClaim ? [volume.name] : [],
        ),
    );

    const mounted = new Set([...claims, ...claimTemplates]);

    return {
        metadata: template.metadata,
        spec: {
            containers: template.spec.containers.map((container) => ({
                ...container,
                volumeMounts: container.volumeMounts?.filter((mount) => mounted.has(mount.name)),
            })),
            volumes: template.spec.volumes?.filter((volume) => claims.has(volume.name)),
        },
    };
}

function podTemplateOf(workload: Workload) {
    return workload.kind === "CronJob"
        ? workload.spec.jobTemplate.spec.template
        : workload.spec.template;
}

function withTemplate(workload: Workload, template: PodTemplate): Workload {
    return workload.kind === "CronJob"
        ? { ...workload, spec: { ...workload.spec, jobTemplate: { spec: { template } } } }
        : { ...workload, spec: { ...workload.spec, template } };
}

/** Whether a Service with this selector picks the pods a template makes. */
function selects(selector: Record<string, string> | undefined, labels: Record<string, string>) {
    const entries = Object.entries(selector ?? {});

    return entries.length > 0 && entries.every(([key, value]) => labels[key] === value);
}

/** The items at `path`, or none when the API server answers with one of `skipped`. */
async function listOrNone<TSchema extends typeof routeListSchema | typeof ingressListSchema>(
    client: KubernetesClient,
    schema: TSchema,
    path: string,
    skipped: number[],
    signal?: AbortSignal,
): Promise<v.InferOutput<TSchema>["items"]> {
    try {
        return (await client.json(schema, "GET", path, { signal })).items;
    } catch (error) {
        if (error instanceof KubernetesApiError && skipped.includes(error.status)) return [];
        throw error;
    }
}

/**
 * Whether a route's backend is one of the Services `names` in `namespace`, where the route is. A
 * backend without a namespace is in the route's own.
 */
function routesTo(
    ref: { name: string; group?: string; kind?: string; namespace?: string },
    namespace: string,
    names: Set<string>,
) {
    return (
        (ref.group ?? "") === "" &&
        (ref.kind ?? "Service") === "Service" &&
        (ref.namespace ?? namespace) === namespace &&
        names.has(ref.name)
    );
}

/**
 * A snapshot of a workload Clowder didn't deploy, as manifests: the workload, the Services that
 * select its pods, and the Ingresses and HTTPRoutes routing to those Services. It keeps what the
 * canvas draws (names, images, ports, claims, hostnames) and nothing that can hold a secret: no
 * annotations, environment, command, arguments, or Secret and ConfigMap volumes.
 */
export async function workloadSnapshot(
    client: KubernetesClient,
    namespace: string,
    kind: string,
    name: string,
    signal?: AbortSignal,
) {
    const type = importableKind(kind);
    const path = `${collectionPath(type, namespace)}/${encodeURIComponent(name)}`;
    const response = await client.request("GET", path, { signal });
    const raw = await response.json();

    if (v.parse(labelledSchema, raw).metadata.labels?.[RESOURCE_LABEL])
        throw new TypeError(`${kind}/${name} is deployed by Clowder already.`);

    const parsed = v.parse(workloadSchema, raw);

    const template = claimsOnly(
        podTemplateOf(parsed),
        parsed.kind === "StatefulSet"
            ? (parsed.spec.volumeClaimTemplates ?? []).map(({ metadata }) => metadata.name)
            : [],
    );

    const workload = withTemplate(parsed, template);
    const labels = template.metadata.labels ?? {};
    const scope = `/namespaces/${encodeURIComponent(namespace)}`;

    const [services, ingresses, routes] = await Promise.all([
        client.json(serviceListSchema, "GET", `/api/v1${scope}/services`, { signal }),
        // 404: the cluster doesn't serve Ingresses.
        listOrNone(
            client,
            ingressListSchema,
            `/apis/networking.k8s.io/v1${scope}/ingresses`,
            [404],
            signal,
        ),
        // 404: the cluster has no Gateway API. 403: the workloads capability doesn't ask for
        // HTTPRoutes, so a token that can't read them still imports, without its routes.
        listOrNone(
            client,
            routeListSchema,
            `/apis/gateway.networking.k8s.io/v1${scope}/httproutes`,
            [403, 404],
            signal,
        ),
    ]);

    const selected = services.items.filter((service) => selects(service.spec.selector, labels));
    const names = new Set(selected.map((service) => service.metadata.name));

    const routedIngresses = ingresses.filter(({ spec }) =>
        [
            spec.defaultBackend,
            ...(spec.rules ?? []).flatMap((rule) =>
                (rule.http?.paths ?? []).map((item) => item.backend),
            ),
        ].some((backend) => backend?.service && names.has(backend.service.name)),
    );

    // A route can send to a Service of the same name in another namespace, which isn't this one.
    const routedRoutes = routes.filter(({ spec }) =>
        (spec.rules ?? []).some((rule) =>
            (rule.backendRefs ?? []).some((ref) => routesTo(ref, namespace, names)),
        ),
    );

    const documents = [
        workload,
        ...selected.map(({ metadata, spec }) => ({
            apiVersion: "v1",
            kind: "Service",
            metadata,
            spec,
        })),
        ...routedIngresses.map(({ metadata, spec }) => ({
            apiVersion: "networking.k8s.io/v1",
            kind: "Ingress",
            metadata,
            spec,
        })),
        ...routedRoutes.map(({ metadata, spec }) => ({
            apiVersion: "gateway.networking.k8s.io/v1",
            kind: "HTTPRoute",
            metadata,
            spec,
        })),
    ];

    return documents.map((document) => YAML.stringify(document)).join("---\n");
}

const liveSchema = v.object({
    metadata: v.object({ uid: v.string() }),
    spec: v.optional(
        v.object({
            replicas: v.optional(v.nullable(v.number())),
            suspend: v.optional(v.boolean()),
            selector: v.optional(selectorSchema),
        }),
        {},
    ),
});

const jobListSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({
                ownerReferences: v.optional(v.array(v.object({ uid: v.string() }))),
            }),
            spec: v.optional(v.object({ selector: v.optional(selectorSchema) }), {}),
            status: v.optional(v.object({ active: v.optional(v.number()) }), {}),
        }),
    ),
});

/**
 * The pods of a CronJob's running Jobs, each found by the Job's own selector: a CronJob's pod
 * template needn't carry labels. Jobs it owns count whether it scheduled them or someone started
 * one by hand (`kubectl create job --from`), which its `status.active` leaves out. The workloads
 * capability doesn't ask for Jobs, so a token that can't list them shows none.
 */
async function cronJobPods(
    client: KubernetesClient,
    namespace: string,
    uid: string,
    signal?: AbortSignal,
) {
    const jobs = await client
        .json(
            jobListSchema,
            "GET",
            `/apis/batch/v1/namespaces/${encodeURIComponent(namespace)}/jobs`,
            { signal },
        )
        .then(({ items }) => items)
        .catch((error) => {
            if (error instanceof KubernetesApiError && error.status === 403) return [];
            throw error;
        });

    const running = jobs.flatMap(({ metadata, spec, status }) =>
        (status.active ?? 0) > 0 &&
        spec.selector &&
        metadata.ownerReferences?.some((owner) => owner.uid === uid)
            ? [spec.selector]
            : [],
    );

    const pods = await Promise.all(
        running.map((selector) => selectedPods(client, namespace, selector, signal)),
    );

    return pods.flat();
}

/** A placeholder for a workload whose state Clowder can't show, saying why. */
function unknownPlaceholder(kind: string, name: string, error: Error): RuntimeContainer {
    const placeholder = workloadPlaceholder(kind, name, true);
    const known = error instanceof KubernetesApiError && [403, 404].includes(error.status);
    const reason = unreadable(kind, name, error);

    return {
        ...placeholder,
        unreadable: known ? reason : "Clowder can't read it from the cluster.",
        container: {
            ...placeholder.container,
            State: { Status: "exited", Health: { Status: "none" }, Error: reason },
        },
    };
}

/** Why Clowder can't show an imported workload's state, from the API server's answer. */
function unreadable(kind: string, name: string, error: Error) {
    if (!(error instanceof KubernetesApiError))
        return `Clowder can't read it: the API server answered with something it doesn't expect (${error.message}).`;

    if (error.status === 404) return `${kind}/${name} isn't in the cluster any more.`;

    // The workloads capability went away, or the token's role reads workloads but not pods.
    if (error.status === 403)
        return "Clowder can't read it: the cluster's token lacks the workloads permission.";

    return `Clowder can't read it: ${error.message}`;
}

async function workloadContainers(
    client: KubernetesClient,
    object: KubernetesObject,
    signal?: AbortSignal,
): Promise<RuntimeContainer[]> {
    const { kind } = object;
    const { name, namespace = "" } = object.metadata;

    try {
        return await liveContainers(client, kind, namespace, name, signal);
    } catch (error) {
        // One workload Clowder can't read says why on its own card, whether the API server refused
        // it or answered with something unexpected; the project's other cards still load.
        if (error instanceof KubernetesApiError || v.isValiError(error))
            return [unknownPlaceholder(kind, name, error)];

        throw error;
    }
}

/** An imported workload's containers, read live: the workload, then its pods. */
async function liveContainers(
    client: KubernetesClient,
    kind: string,
    namespace: string,
    name: string,
    signal?: AbortSignal,
): Promise<RuntimeContainer[]> {
    const live = await client.json(
        liveSchema,
        "GET",
        `${collectionPath(importableKind(kind), namespace)}/${encodeURIComponent(name)}`,
        { signal },
    );

    const pods =
        kind === "CronJob"
            ? await cronJobPods(client, namespace, live.metadata.uid, signal)
            : live.spec.selector
              ? await selectedPods(client, namespace, live.spec.selector, signal)
              : [];

    const running = pods.flatMap((pod) => podContainers(pod, name));

    if (kind === "CronJob")
        return running.length > 0
            ? running
            : [workloadPlaceholder(kind, name, live.spec.suspend ?? false)];

    if (live.spec.replicas === 0) return [workloadPlaceholder(kind, name, true)];

    return running;
}

/**
 * What each imported resource runs, keyed by resource id: its workload's pods, found by the
 * workload's own selector in its own namespace (a CronJob's by its running Jobs'), since nothing
 * Clowder didn't deploy carries `clowder.run/resource`. `resources` holds each one's snapshot, parsed. Needs the `workloads`
 * capability.
 */
export async function importedContainers(
    client: KubernetesClient,
    resources: { id: string; objects: KubernetesObject[] }[],
    signal?: AbortSignal,
) {
    const entries = await Promise.all(
        resources.map(async ({ id, objects }): Promise<[string, RuntimeContainer[]]> => {
            const workloads = objects.filter((object) =>
                IMPORTABLE_KINDS.some((item) => item.kind === object.kind),
            );

            const containers = await Promise.all(
                workloads.map((object) => workloadContainers(client, object, signal)),
            );

            return [id, containers.flat()];
        }),
    );

    return new Map(entries);
}

/**
 * The workload an imported resource's snapshot shows, or null when it shows none. What can change
 * in the cluster after the import, like images and replicas, is read live instead.
 */
export function importedWorkload(spec: string | null) {
    if (!spec?.trim()) return null;

    let objects: KubernetesObject[];

    try {
        objects = parseManifests(spec);
    } catch {
        return null;
    }

    const parsed = v.safeParse(
        workloadSchema,
        objects.find((object) => IMPORTABLE_KINDS.some((item) => item.kind === object.kind)),
    );

    if (!parsed.success) return null;

    const { kind, metadata, spec: workload } = parsed.output;

    return {
        namespace: metadata.namespace,
        kind,
        name: metadata.name,
        schedule: "schedule" in workload ? workload.schedule : null,
    };
}
