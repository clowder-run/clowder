import * as v from "valibot";
import { isAlias, isMap, isNode, isSeq, stringify, visit, type Document } from "yaml";
import {
    manifestDocuments,
    podSpecPath,
    storageBytes,
    type ManifestWorkload,
} from "@clowder/kubernetes/documents";

// Guided edits of Kubernetes manifests: container env and limits, HTTPRoutes and Ingresses and their
// hostnames, and PVC mounts and sizes. Each edit rewrites only the document it touches, so other
// documents keep their text and comments.

const routeSchema = v.looseObject({
    spec: v.fallback(
        v.looseObject({
            hostnames: v.fallback(v.array(v.string()), []),
            parentRefs: v.fallback(
                v.array(v.looseObject({ name: v.string(), namespace: v.optional(v.string()) })),
                [],
            ),
        }),
        { hostnames: [], parentRefs: [] },
    ),
});

const ingressSchema = v.looseObject({
    spec: v.fallback(
        v.looseObject({
            rules: v.fallback(v.array(v.looseObject({ host: v.optional(v.string()) })), []),
        }),
        { rules: [] },
    ),
});

/** How a domain reaches a workload: an HTTPRoute through a Gateway, or an Ingress. */
export type RouteKind = "HTTPRoute" | "Ingress";

export type ManifestRoute = {
    kind: RouteKind;
    name: string;
    hostnames: string[];
    /** An HTTPRoute's Gateways as `namespace/name`; none for an Ingress. */
    gateways: string[];
};

/** A container, by its workload's kind and name and its own name. */
export type ManifestContainer = { kind: string; workload: string; container: string };

export function containerKey(target: ManifestContainer) {
    return `${target.kind}/${target.workload}/${target.container}`;
}

export function manifestContainers(workloads: ManifestWorkload[]): ManifestContainer[] {
    return workloads.flatMap(({ kind, name, pod }) =>
        pod.containers.map((container) => ({ kind, workload: name, container: container.name })),
    );
}

/** Every container's `env` entry; `value` is null for one set from a Secret, ConfigMap or field. */
export function manifestEnvironment(workloads: ManifestWorkload[]) {
    return workloads.flatMap(({ kind, name, pod }) =>
        pod.containers.flatMap((container) =>
            container.env.map((entry) => ({
                kind,
                workload: name,
                container: container.name,
                key: entry.name,
                value: entry.valueFrom ? null : (entry.value ?? ""),
            })),
        ),
    );
}

/** Runs `edit` on the `kind` object named `name` and splices its document back into `spec`. */
function editDocument(
    spec: string,
    kind: string,
    name: string,
    edit: (document: Document.Parsed) => void,
) {
    const found = manifestDocuments(spec).find(
        (entry) => entry.kind === kind && entry.name === name,
    );

    if (!found) throw new Error(`${kind}/${name} is no longer in the manifests.`);

    edit(found.document);

    const [start, , end] = found.document.range;

    return `${spec.slice(0, start)}${found.document.toString()}${spec.slice(end)}`;
}

function containerNode(document: Document.Parsed, kind: string, container: string) {
    const containers = document.getIn([...podSpecPath(kind), "containers"], true);

    const node = isSeq(containers)
        ? containers.items.find((item) => isMap(item) && item.get("name") === container)
        : undefined;

    if (!isMap(node)) throw new Error(`Container ${container} is no longer in the manifests.`);

    return node;
}

/** Sets a container's `env` value, or removes the entry when `value` is undefined. */
export function setManifestEnvironment(
    spec: string,
    kind: string,
    workload: string,
    container: string,
    key: string,
    value: string | undefined,
) {
    return editDocument(spec, kind, workload, (document) => {
        const node = containerNode(document, kind, container);
        const env = node.get("env", true);

        const index = isSeq(env)
            ? env.items.findIndex((item) => isMap(item) && item.get("name") === key)
            : -1;

        const entry = isSeq(env) ? env.items[index] : undefined;

        if (value === undefined) {
            if (!isSeq(env) || index === -1) return;

            env.delete(index);

            if (env.items.length === 0) node.delete("env");

            return;
        }

        if (isMap(entry)) {
            if (entry.has("valueFrom"))
                throw new Error(`${key} is set from a reference. Edit it in the manifests.`);

            entry.set("value", value);
        } else if (isSeq(env)) env.add(document.createNode({ name: key, value }));
        else node.set("env", document.createNode([{ name: key, value }]));
    });
}

/** Every container's CPU and memory limits as Kubernetes quantities; empty without one. */
export function manifestLimits(workloads: ManifestWorkload[]) {
    return workloads.flatMap(({ kind, name, pod }) =>
        pod.containers.map((container) => ({
            kind,
            workload: name,
            container: container.name,
            cpus: container.resources.limits?.cpu ?? "",
            memory: container.resources.limits?.memory ?? "",
        })),
    );
}

/** Sets a container's CPU and memory limits; an empty one is removed. Its requests stay. */
export function setManifestLimits(
    spec: string,
    { kind, workload, container }: ManifestContainer,
    cpus: string,
    memory: string,
) {
    return editDocument(spec, kind, workload, (document) => {
        const node = containerNode(document, kind, container);

        const blocks = [["resources"], ["resources", "limits"]];

        // Writing through an anchor or a merge would change, or miss, what shares it.
        for (const path of [
            ...blocks,
            ["resources", "<<"],
            ["resources", "limits", "<<"],
            ["resources", "limits", "cpu"],
            ["resources", "limits", "memory"],
        ]) {
            const block = node.getIn(path, true);

            if (isAlias(block) || (isNode(block) && block.anchor))
                throw new Error(`${container} shares its limits. Edit them in the manifests.`);
        }

        // An empty `resources:` or `limits:` is null, which can't hold a limit.
        for (const path of blocks)
            if (node.hasIn(path) && !isMap(node.getIn(path, true))) node.deleteIn(path);

        for (const [key, value] of [
            ["cpu", cpus],
            ["memory", memory],
        ]) {
            const path = ["resources", "limits", key];

            if (value) node.setIn(path, value);
            else if (node.hasIn(path)) node.deleteIn(path);
        }

        for (const path of [["resources", "limits"], ["resources"]]) {
            const block = node.getIn(path, true);

            if (isMap(block) && block.items.length === 0) node.deleteIn(path);
        }
    });
}

/**
 * The HTTPRoutes and Ingresses, the hostnames they answer and the Gateways an HTTPRoute attaches
 * to, as `namespace/name`; `namespace` is the route's own when it names none. An HTTPRoute without
 * hostnames answers every hostname on its Gateway; an Ingress's are the hosts of its rules.
 */
export function manifestRoutes(spec: string, namespace: string) {
    return manifestDocuments(spec).flatMap<ManifestRoute>(({ kind, name, document }) => {
        if (kind === "Ingress") {
            const { rules } = v.parse(ingressSchema, document.toJS()).spec;

            return [
                {
                    kind: "Ingress",
                    name,
                    hostnames: [
                        ...new Set(rules.flatMap((rule) => (rule.host ? [rule.host] : []))),
                    ],
                    gateways: [],
                },
            ];
        }

        if (kind !== "HTTPRoute") return [];

        const route = v.parse(routeSchema, document.toJS()).spec;

        return [
            {
                kind: "HTTPRoute",
                name,
                hostnames: route.hostnames,
                gateways: route.parentRefs.map(
                    (parent) => `${parent.namespace ?? namespace}/${parent.name}`,
                ),
            },
        ];
    });
}

/**
 * Replaces the hostnames of an HTTPRoute or an Ingress. An Ingress keeps its rules without a host,
 * drops those for removed hosts and gets a copy of its first rule's paths for each new one.
 * Refuses none: an HTTPRoute would answer every hostname on its Gateway.
 */
export function setRouteHostnames(
    spec: string,
    kind: RouteKind,
    route: string,
    hostnames: string[],
) {
    if (hostnames.length === 0)
        throw new Error(
            kind === "HTTPRoute"
                ? `Without hostnames, HTTPRoute ${route} would answer every hostname on its Gateway. Remove the route in the manifests instead.`
                : `Ingress ${route} needs a host. Remove it in the manifests instead.`,
        );

    if (kind === "HTTPRoute")
        return editDocument(spec, kind, route, (document) =>
            document.setIn(["spec", "hostnames"], document.createNode(hostnames)),
        );

    return editDocument(spec, kind, route, (document) => {
        const found = document.getIn(["spec", "rules"], true);
        const defaultBackend = document.getIn(["spec", "defaultBackend"], true);

        if (!isSeq(found) && !isNode(defaultBackend))
            throw new Error(`Ingress ${route} has no rules. Edit it in the manifests.`);

        const rules = isSeq(found) ? found : document.createNode([]);

        if (!isSeq(found)) document.setIn(["spec", "rules"], rules);

        // New hosts copy the first rule's paths, or send everything to the default backend.
        const template = rules.items.find((rule) => isMap(rule) && rule.has("http"));

        const paths = isMap(template) ? template.get("http", true) : undefined;

        // Plain copies: an anchor or alias in the original can't be duplicated or left dangling.
        const http = isNode(paths)
            ? document.createNode(paths.toJS(document))
            : isNode(defaultBackend)
              ? document.createNode({
                    paths: [
                        { path: "/", pathType: "Prefix", backend: defaultBackend.toJS(document) },
                    ],
                })
              : undefined;

        const removed = rules.items.filter(
            (rule) =>
                isMap(rule) && rule.has("host") && !hostnames.includes(String(rule.get("host"))),
        );

        // An alias whose anchor sits in a removed rule would dangle, so it gets its own copy.
        const anchored = new Set<unknown>();

        for (const rule of removed)
            if (isNode(rule))
                visit(rule, (_, node) => {
                    if (isNode(node) && node.anchor) anchored.add(node);
                });

        // While the anchors still exist, so the aliases resolve.
        visit(document, {
            Alias(_, alias) {
                const target = alias.resolve(document);

                if (anchored.has(target) && isNode(target))
                    return document.createNode(target.toJS(document));
            },
        });

        rules.items = rules.items.filter((rule) => !removed.includes(rule));

        const hosts = new Set(rules.items.map((rule) => (isMap(rule) ? rule.get("host") : null)));

        for (const host of hostnames.filter((entry) => !hosts.has(entry))) {
            if (!isNode(http))
                throw new Error(`Ingress ${route} has no paths to copy. Edit it in the manifests.`);

            rules.add(document.createNode({ host, http: http.clone() }));
        }
    });
}

/** An HTTPRoute named `name` sending `hostname` to port `port` of Service `service`, through `gateway` (`namespace/name`). */
export function httpRouteObject(
    name: string,
    gateway: string,
    hostname: string,
    service: string,
    port: number,
) {
    const [namespace, gatewayName] = gateway.split("/");

    return {
        apiVersion: "gateway.networking.k8s.io/v1",
        kind: "HTTPRoute",
        metadata: { name },
        spec: {
            parentRefs: [{ name: gatewayName, namespace }],
            hostnames: [hostname],
            rules: [{ backendRefs: [{ name: service, port }] }],
        },
    };
}

/** An Ingress named `name` of class `ingressClass` sending `hostname` to port `port` of Service `service`. */
export function ingressObject(
    name: string,
    ingressClass: string,
    hostname: string,
    service: string,
    port: number,
) {
    return {
        apiVersion: "networking.k8s.io/v1",
        kind: "Ingress",
        metadata: { name },
        spec: {
            ingressClassName: ingressClass,
            rules: [
                {
                    host: hostname,
                    http: {
                        paths: [
                            {
                                path: "/",
                                pathType: "Prefix",
                                backend: { service: { name: service, port: { number: port } } },
                            },
                        ],
                    },
                },
            ],
        },
    };
}

const labelsSchema = v.fallback(v.record(v.string(), v.string()), {});

const serviceSchema = v.looseObject({
    spec: v.fallback(
        v.looseObject({
            selector: labelsSchema,
            ports: v.fallback(
                v.array(
                    v.looseObject({
                        name: v.optional(v.string()),
                        port: v.number(),
                        protocol: v.optional(v.string()),
                    }),
                ),
                [],
            ),
        }),
        { selector: {}, ports: [] },
    ),
});

/** A port of a Service, for the backend of an HTTPRoute or an Ingress. */
export type ServicePort = { service: string; port: number; name: string | undefined };

/** The ports of every Service selecting the workload's pods, in manifest order. */
export function workloadServicePorts(spec: string, kind: string, workload: string): ServicePort[] {
    const documents = manifestDocuments(spec);

    const found = documents.find((entry) => entry.kind === kind && entry.name === workload);

    if (!found) return [];

    const node = found.document.getIn(
        [...podSpecPath(kind).slice(0, -1), "metadata", "labels"],
        true,
    );

    const labels = v.parse(labelsSchema, isMap(node) ? node.toJS(found.document) : {});

    return documents.flatMap(({ kind, name, document }) => {
        if (kind !== "Service") return [];

        const { selector, ports } = v.parse(serviceSchema, document.toJS()).spec;
        const entries = Object.entries(selector);

        return entries.length && entries.every(([key, value]) => labels[key] === value)
            ? // HTTP is TCP; a UDP twin on the same number would be a second, unusable choice.
              ports.flatMap((port) =>
                  (port.protocol ?? "TCP") === "TCP"
                      ? [{ service: name, port: port.port, name: port.name }]
                      : [],
              )
            : [];
    });
}

/** The port a website most likely listens on: one named http or web, then 80, 8080, the first. */
export function preferredServicePort(ports: ServicePort[]) {
    return (
        ports.find((entry) => entry.name === "http" || entry.name === "web") ??
        ports.find((entry) => entry.port === 80) ??
        ports.find((entry) => entry.port === 8080) ??
        ports[0]
    );
}

/**
 * Throws unless port `port` of Service `service` selects the workload's pods and no `route` is
 * named after the workload yet, since a new one takes its name.
 */
function checkNewRoute(
    spec: string,
    kind: string,
    workload: string,
    service: string,
    port: number,
    route: RouteKind,
) {
    const documents = manifestDocuments(spec);

    if (!documents.some((entry) => entry.kind === kind && entry.name === workload))
        throw new Error(`${kind}/${workload} is no longer in the manifests.`);

    const ports = workloadServicePorts(spec, kind, workload);

    if (ports.length === 0)
        throw new Error(
            `No Service with a port selects ${workload}'s pods. Add one in the Manifests tab, then add the domain.`,
        );

    if (!ports.some((entry) => entry.service === service && entry.port === port))
        throw new Error(`Service ${service} has no port ${port} for ${workload}'s pods.`);

    if (documents.some((entry) => entry.kind === route && entry.name === workload))
        throw new Error(`${route} ${workload} already exists. Add the domain to it instead.`);
}

function appendDocument(spec: string, document: string) {
    return `${spec.replace(/\n*$/u, "\n")}---\n${document}`;
}

/**
 * Appends an HTTPRoute, named after the workload, that sends `hostname` through `gateway`
 * (`namespace/name`) to `port` of `service`, a Service selecting the workload's pods.
 */
export function addRoute(
    spec: string,
    kind: string,
    workload: string,
    hostname: string,
    gateway: string,
    service: string,
    port: number,
) {
    checkNewRoute(spec, kind, workload, service, port, "HTTPRoute");

    return appendDocument(
        spec,
        stringify(httpRouteObject(workload, gateway, hostname, service, port)),
    );
}

/**
 * Appends an Ingress of class `ingressClass`, named after the workload, that sends `hostname` to
 * `port` of `service`, a Service selecting the workload's pods. No TLS block: HTTPS uses the
 * controller's default certificate.
 */
export function addIngress(
    spec: string,
    kind: string,
    workload: string,
    hostname: string,
    ingressClass: string,
    service: string,
    port: number,
) {
    checkNewRoute(spec, kind, workload, service, port, "Ingress");

    return appendDocument(
        spec,
        stringify(ingressObject(workload, ingressClass, hostname, service, port)),
    );
}

/**
 * The kind of route a new domain gets: an HTTPRoute when some Gateway takes the project's routes,
 * else an Ingress when the cluster has an IngressClass, else none.
 */
export function newRouteKind(gateways: number, ingressClasses: number): RouteKind | null {
    if (gateways > 0) return "HTTPRoute";

    return ingressClasses > 0 ? "Ingress" : null;
}

/**
 * Mounts the claim `claim` at `path` in a container, adding a ReadWriteOnce PersistentVolumeClaim
 * of `size` when the manifests have none by that name. No storage class, so the cluster's default
 * provisions it (local-path on k3s). A Deployment without a strategy gets `Recreate`.
 */
export function addManifestVolume(
    spec: string,
    kind: string,
    workload: string,
    container: string,
    claim: string,
    path: string,
    size: string,
) {
    const exists = manifestDocuments(spec).some(
        (entry) => entry.kind === "PersistentVolumeClaim" && entry.name === claim,
    );

    const mounted = editDocument(spec, kind, workload, (document) => {
        const node = containerNode(document, kind, container);
        const mounts = node.get("volumeMounts", true);

        if (
            isSeq(mounts) &&
            mounts.items.some((item) => isMap(item) && item.get("mountPath") === path)
        )
            throw new Error(`${container} already mounts something at ${path}.`);

        const volumesPath = [...podSpecPath(kind), "volumes"];
        const volumes = document.getIn(volumesPath, true);
        const items = isSeq(volumes) ? volumes.items.filter(isMap) : [];

        const existing = items.find(
            (item) => item.getIn(["persistentVolumeClaim", "claimName"]) === claim,
        );

        const name = existing ? existing.get("name") : claim;

        if (!existing) {
            if (items.some((item) => item.get("name") === claim))
                throw new Error(
                    `${workload} already has a volume named ${claim}. Pick another name.`,
                );

            const volume = { name: claim, persistentVolumeClaim: { claimName: claim } };

            if (isSeq(volumes)) volumes.add(document.createNode(volume));
            else document.setIn(volumesPath, document.createNode([volume]));
        }

        // A rolling update would start the new pod while the old one holds the ReadWriteOnce claim,
        // which never schedules on another node. A strategy the user wrote is kept.
        if (kind === "Deployment" && !document.hasIn(["spec", "strategy"]))
            document.setIn(["spec", "strategy"], document.createNode({ type: "Recreate" }));

        const mount = { name, mountPath: path };

        if (isSeq(mounts)) mounts.add(document.createNode(mount));
        else node.set("volumeMounts", document.createNode([mount]));
    });

    if (exists) return mounted;

    const claimObject = {
        apiVersion: "v1",
        kind: "PersistentVolumeClaim",
        metadata: { name: claim },
        spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: size } } },
    };

    return `${mounted.replace(/\n*$/u, "\n")}---\n${stringify(claimObject)}`;
}

/**
 * Unmounts whatever a container mounts at `path`, and drops the pod's volume once nothing mounts
 * it. The PersistentVolumeClaim stays: Clowder never deletes one, so its data is kept.
 */
export function removeManifestMount(
    spec: string,
    kind: string,
    workload: string,
    container: string,
    path: string,
) {
    return editDocument(spec, kind, workload, (document) => {
        const node = containerNode(document, kind, container);
        const mounts = node.get("volumeMounts", true);

        if (!isSeq(mounts)) return;

        const index = mounts.items.findIndex(
            (item) => isMap(item) && item.get("mountPath") === path,
        );

        const mount = mounts.items[index];

        if (!isMap(mount)) return;

        const volume = mount.get("name");

        mounts.delete(index);

        if (mounts.items.length === 0) node.delete("volumeMounts");

        const pod = podSpecPath(kind);

        const used = ["containers", "initContainers"].some((field) => {
            const containers = document.getIn([...pod, field], true);

            return (
                isSeq(containers) &&
                containers.items.some((item) => {
                    const used = isMap(item) ? item.get("volumeMounts", true) : undefined;

                    return (
                        isSeq(used) &&
                        used.items.some((entry) => isMap(entry) && entry.get("name") === volume)
                    );
                })
            );
        });

        const volumes = document.getIn([...pod, "volumes"], true);

        if (used || !isSeq(volumes)) return;

        const at = volumes.items.findIndex((item) => isMap(item) && item.get("name") === volume);

        if (at !== -1) volumes.delete(at);

        if (volumes.items.length === 0) document.deleteIn([...pod, "volumes"]);
    });
}

/** Sets a PersistentVolumeClaim's storage request. Refuses a smaller one: volumes never shrink. */
export function setClaimSize(spec: string, claim: string, size: string) {
    const next = storageBytes(size);

    if (next === null) throw new Error(`${size} isn't a size Kubernetes reads, such as 10Gi.`);

    return editDocument(spec, "PersistentVolumeClaim", claim, (document) => {
        const path = ["spec", "resources", "requests", "storage"];
        const current = storageBytes(String(document.getIn(path) ?? ""));

        if (current !== null && next < current)
            throw new Error(`${claim} can only grow: Kubernetes can't shrink a volume.`);

        document.setIn(path, size);
    });
}

/** Removes every pod volume naming `claim`, and the mounts of those volumes in every container. */
function unmountClaim(document: Document.Parsed, pod: string[], claim: string) {
    const volumes = document.getIn([...pod, "volumes"], true);

    if (!isSeq(volumes)) return;

    const names = new Set(
        volumes.items.flatMap((item) =>
            isMap(item) && item.getIn(["persistentVolumeClaim", "claimName"]) === claim
                ? [item.get("name")]
                : [],
        ),
    );

    volumes.items = volumes.items.filter((item) => !(isMap(item) && names.has(item.get("name"))));

    if (volumes.items.length === 0) document.deleteIn([...pod, "volumes"]);

    for (const field of ["containers", "initContainers"]) {
        const containers = document.getIn([...pod, field], true);

        for (const container of isSeq(containers) ? containers.items : []) {
            const mounts = isMap(container) ? container.get("volumeMounts", true) : undefined;

            if (!isMap(container) || !isSeq(mounts)) continue;

            mounts.items = mounts.items.filter(
                (mount) => !(isMap(mount) && names.has(mount.get("name"))),
            );

            if (mounts.items.length === 0) container.delete("volumeMounts");
        }
    }
}

/**
 * Drops the PersistentVolumeClaim `claim` from the manifests, along with every pod volume that
 * names it, even unmounted ones, which would still hold it. The claim and its data stay on the
 * cluster, where the next deploy keeps it as a volume card.
 */
export function removeManifestClaim(spec: string, claim: string) {
    let edited = spec;

    for (const { kind, name, document } of manifestDocuments(spec)) {
        const pod = podSpecPath(kind);
        const volumes = pod.length ? document.getIn([...pod, "volumes"], true) : undefined;

        const uses =
            isSeq(volumes) &&
            volumes.items.some(
                (item) =>
                    isMap(item) && item.getIn(["persistentVolumeClaim", "claimName"]) === claim,
            );

        if (uses)
            edited = editDocument(edited, kind, name, (node) => unmountClaim(node, pod, claim));
    }

    const found = manifestDocuments(edited).find(
        (entry) => entry.kind === "PersistentVolumeClaim" && entry.name === claim,
    );

    if (!found) throw new Error(`PersistentVolumeClaim/${claim} is no longer in the manifests.`);

    const [start, , end] = found.document.range;

    return `${edited.slice(0, start)}${edited.slice(end)}`;
}
