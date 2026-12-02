import * as v from "valibot";
import { isMap, isSeq, parseAllDocuments, stringify, type Document } from "yaml";
import { parseManifests } from "@clowder/kubernetes/manifests";

// Guided edits of Kubernetes manifests: container env, HTTPRoute hostnames, and PVC mounts. Each
// edit rewrites only the document it touches, so other documents keep their text and comments.

/**
 * Where each workload kind Clowder can edit keeps its pod spec. Pods and Jobs are left out (their
 * pod spec is immutable once applied), as are ReplicaSets (they don't replace running pods), CRDs
 * and anything else: those are edited as YAML.
 */
const POD_SPEC_PATHS = new Map([
    ["Deployment", ["spec", "template", "spec"]],
    ["StatefulSet", ["spec", "template", "spec"]],
    ["DaemonSet", ["spec", "template", "spec"]],
    ["CronJob", ["spec", "jobTemplate", "spec", "template", "spec"]],
]);

const scalar = v.pipe(v.union([v.string(), v.number(), v.boolean()]), v.transform(String));

const containerSchema = v.looseObject({
    name: v.string(),
    env: v.fallback(
        v.array(
            v.looseObject({
                name: v.string(),
                value: v.optional(scalar),
                valueFrom: v.optional(v.looseObject({})),
            }),
        ),
        [],
    ),
    volumeMounts: v.fallback(
        v.array(v.looseObject({ name: v.string(), mountPath: v.string() })),
        [],
    ),
});

const podSpecSchema = v.looseObject({
    containers: v.array(containerSchema),
    volumes: v.fallback(
        v.array(
            v.looseObject({
                name: v.string(),
                persistentVolumeClaim: v.optional(v.looseObject({ claimName: v.string() })),
            }),
        ),
        [],
    ),
});

const identitySchema = v.looseObject({
    kind: v.string(),
    metadata: v.looseObject({ name: v.string() }),
});

const routeSchema = v.looseObject({
    spec: v.fallback(v.looseObject({ hostnames: v.fallback(v.array(v.string()), []) }), {
        hostnames: [],
    }),
});

const claimTemplatesSchema = v.looseObject({
    spec: v.looseObject({
        volumeClaimTemplates: v.fallback(
            v.array(
                v.looseObject({
                    metadata: v.looseObject({ name: v.string() }),
                    spec: v.fallback(
                        v.looseObject({
                            resources: v.fallback(
                                v.looseObject({
                                    requests: v.fallback(
                                        v.looseObject({ storage: v.optional(scalar) }),
                                        {},
                                    ),
                                }),
                                { requests: {} },
                            ),
                        }),
                        { resources: { requests: {} } },
                    ),
                }),
            ),
            [],
        ),
    }),
});

/** The documents with their kind and name; throws a ManifestError on manifests Clowder can't deploy. */
function manifestDocuments(spec: string) {
    parseManifests(spec);

    return parseAllDocuments(spec).flatMap((document) => {
        const parsed = v.safeParse(identitySchema, document.toJS());

        return parsed.success
            ? [{ kind: parsed.output.kind, name: parsed.output.metadata.name, document }]
            : [];
    });
}

type ManifestDocument = ReturnType<typeof manifestDocuments>[number];

function workloadsOf(documents: ManifestDocument[]) {
    return documents.flatMap(({ kind, name, document }) => {
        const path = POD_SPEC_PATHS.get(kind);
        const node = path ? document.getIn(path, true) : undefined;
        const pod = isMap(node) ? v.safeParse(podSpecSchema, node.toJS(document)) : null;

        return pod?.success ? [{ kind, name, pod: pod.output }] : [];
    });
}

/** The workloads Clowder can edit, with their pod spec. Throws a ManifestError on manifests it can't deploy. */
export function manifestWorkloads(spec: string) {
    return workloadsOf(manifestDocuments(spec));
}

export type ManifestWorkload = ReturnType<typeof manifestWorkloads>[number];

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

function podSpecPath(kind: string) {
    return POD_SPEC_PATHS.get(kind) ?? [];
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

/** The HTTPRoutes and the hostnames they answer; none means every hostname on their Gateway. */
export function manifestRoutes(spec: string) {
    return manifestDocuments(spec).flatMap(({ kind, name, document }) =>
        kind === "HTTPRoute"
            ? [{ name, hostnames: v.parse(routeSchema, document.toJS()).spec.hostnames }]
            : [],
    );
}

/** Replaces an HTTPRoute's hostnames. Refuses none, which would answer every hostname on the Gateway. */
export function setRouteHostnames(spec: string, route: string, hostnames: string[]) {
    if (hostnames.length === 0)
        throw new Error(
            `Without hostnames, HTTPRoute ${route} would answer every hostname on its Gateway. Remove the route in the manifests instead.`,
        );

    return editDocument(spec, "HTTPRoute", route, (document) =>
        document.setIn(["spec", "hostnames"], document.createNode(hostnames)),
    );
}

export type ManifestMount = { kind: string; workload: string; container: string; path: string };

/**
 * The PersistentVolumeClaims in the manifests and StatefulSet claim templates, with where each is
 * mounted. Claim templates are `template` volumes, edited in the manifests.
 */
export function manifestVolumes(spec: string) {
    const documents = manifestDocuments(spec);

    const mounts = workloadsOf(documents).flatMap(({ kind, name, pod }) => {
        // A StatefulSet mounts its claim templates by their own name.
        const claims = new Map(
            pod.volumes.flatMap((volume) =>
                volume.persistentVolumeClaim
                    ? [[volume.name, volume.persistentVolumeClaim.claimName] as const]
                    : [],
            ),
        );

        return pod.containers.flatMap((container) =>
            container.volumeMounts.map((mount) => ({
                claim: claims.get(mount.name) ?? `${kind}/${name}/${mount.name}`,
                kind,
                workload: name,
                container: container.name,
                path: mount.mountPath,
            })),
        );
    });

    const claims = documents.flatMap(({ kind, name, document }) => {
        if (kind === "PersistentVolumeClaim")
            return [
                {
                    name,
                    key: name,
                    size: String(
                        document.getIn(["spec", "resources", "requests", "storage"]) ?? "",
                    ),
                    template: false,
                },
            ];

        if (kind !== "StatefulSet") return [];

        const parsed = v.safeParse(claimTemplatesSchema, document.toJS());

        return (parsed.success ? parsed.output.spec.volumeClaimTemplates : []).map((template) => ({
            name: template.metadata.name,
            key: `${kind}/${name}/${template.metadata.name}`,
            size: template.spec.resources.requests.storage ?? "",
            template: true,
        }));
    });

    // `key` stays: claim templates of different StatefulSets may share a name.
    return claims.map((claim) => ({
        ...claim,
        mounts: mounts.flatMap(({ claim: mounted, ...mount }) =>
            mounted === claim.key ? [mount] : [],
        ),
    }));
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
