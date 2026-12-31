import * as v from "valibot";
import { isMap } from "yaml";
import { parseManifestDocuments, parseManifests } from "./manifests";

// Manifests read as YAML documents, so the canvas can draw them and guided edits can rewrite one
// document while the others keep their text and comments. Browser-safe: the web app imports it.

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
    resources: v.fallback(
        v.looseObject({
            limits: v.optional(
                v.looseObject({ cpu: v.optional(scalar), memory: v.optional(scalar) }),
            ),
        }),
        {},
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

const claimSpecSchema = v.fallback(
    v.looseObject({
        storageClassName: v.optional(v.string()),
        resources: v.fallback(
            v.looseObject({
                requests: v.fallback(v.looseObject({ storage: v.optional(scalar) }), {}),
            }),
            { requests: {} },
        ),
    }),
    { resources: { requests: {} } },
);

const claimSchema = v.looseObject({ spec: claimSpecSchema });

const claimTemplatesSchema = v.looseObject({
    spec: v.looseObject({
        volumeClaimTemplates: v.fallback(
            v.array(
                v.looseObject({
                    metadata: v.looseObject({ name: v.string() }),
                    spec: claimSpecSchema,
                }),
            ),
            [],
        ),
    }),
});

/** The documents with their kind and name; throws a ManifestError on manifests Clowder can't deploy. */
export function manifestDocuments(spec: string) {
    parseManifests(spec);

    return parseManifestDocuments(spec).flatMap((document) => {
        const parsed = v.safeParse(identitySchema, document.toJS());

        return parsed.success
            ? [{ kind: parsed.output.kind, name: parsed.output.metadata.name, document }]
            : [];
    });
}

type ManifestDocument = ReturnType<typeof manifestDocuments>[number];

/** The path of a workload kind's pod spec; empty for kinds Clowder doesn't edit. */
export function podSpecPath(kind: string) {
    return POD_SPEC_PATHS.get(kind) ?? [];
}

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

export type ManifestMount = { kind: string; workload: string; container: string; path: string };

/**
 * The PersistentVolumeClaims the manifests define, StatefulSet claim templates, and claims they
 * only mount, with where each is mounted:
 *
 * - `template`: a claim template, named `<template>-<statefulset>` like the claims it makes
 *   (`<template>-<statefulset>-<n>`), edited in the manifests.
 * - `owned`: false for a claim mounted by name but defined elsewhere, such as another resource's.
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

    const declared = documents.flatMap(({ kind, name, document }) => {
        if (kind === "PersistentVolumeClaim") {
            const { spec } = v.parse(claimSchema, document.toJS());

            return [
                {
                    name,
                    key: name,
                    size: spec.resources.requests.storage ?? "",
                    storageClass: spec.storageClassName,
                    template: false,
                    owned: true,
                },
            ];
        }

        if (kind !== "StatefulSet") return [];

        const parsed = v.safeParse(claimTemplatesSchema, document.toJS());

        return (parsed.success ? parsed.output.spec.volumeClaimTemplates : []).map((template) => ({
            name: `${template.metadata.name}-${name}`,
            key: `${kind}/${name}/${template.metadata.name}`,
            size: template.spec.resources.requests.storage ?? "",
            storageClass: template.spec.storageClassName,
            template: true,
            owned: true,
        }));
    });

    const keys = new Set(declared.map((claim) => claim.key));

    // Mounted through `persistentVolumeClaim.claimName` (never a `Kind/name/volume` key).
    const elsewhere = [
        ...new Set(
            mounts.flatMap(({ claim }) => (keys.has(claim) || claim.includes("/") ? [] : [claim])),
        ),
    ].map((name) => ({
        name,
        key: name,
        size: "",
        storageClass: undefined,
        template: false,
        owned: false,
    }));

    // `key` stays: it tells apart claims that share a name, as Settings' rows need.
    return [...declared, ...elsewhere].map((claim) => ({
        ...claim,
        mounts: mounts.flatMap(({ claim: mounted, ...mount }) =>
            mounted === claim.key ? [mount] : [],
        ),
    }));
}

export type ManifestVolume = ReturnType<typeof manifestVolumes>[number];

export const STORAGE_UNITS = new Map([
    ["", 1],
    ["k", 1e3],
    ["M", 1e6],
    ["G", 1e9],
    ["T", 1e12],
    ["P", 1e15],
    ["E", 1e18],
    ["Ki", 2 ** 10],
    ["Mi", 2 ** 20],
    ["Gi", 2 ** 30],
    ["Ti", 2 ** 40],
    ["Pi", 2 ** 50],
    ["Ei", 2 ** 60],
]);

/** Bytes in a storage quantity like `10Gi` or `500M`; null for one Clowder doesn't read. */
export function storageBytes(quantity: string) {
    const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$/u.exec(quantity.trim());

    return match ? Number(match[1]) * (STORAGE_UNITS.get(match[2] ?? "") ?? 1) : null;
}
