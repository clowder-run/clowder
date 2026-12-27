import * as v from "valibot";
import { readOctalModes } from "@clowder/config/yaml-modes";
import YAML from "yaml";

/** Set on every object Clowder applies, so it can find and prune them later. */
export const MANAGED_BY_LABEL = "app.kubernetes.io/managed-by";

export const RESOURCE_LABEL = "clowder.run/resource";

/** On a workload's pods: the workload's name, so pods are told apart without reading names. */
export const WORKLOAD_LABEL = "clowder.run/workload";

/** A manifest the user wrote can't be deployed; the message says why. */
export class ManifestError extends Error {}

const labelsSchema = v.record(v.string(), v.string());

// A Kubernetes apiVersion: `v1`, `apps/v1`, `gateway.networking.k8s.io/v1beta1`, `example.com/v1-beta1`.
// Strict so discovery can never traverse out of `/api/` or `/apis/`.
export const API_VERSION =
    /^(?:[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*\/)?[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u;

const objectSchema = v.looseObject({
    apiVersion: v.pipe(v.string(), v.nonEmpty()),
    kind: v.pipe(v.string(), v.nonEmpty()),
    metadata: v.looseObject({
        name: v.pipe(v.string(), v.nonEmpty()),
        namespace: v.optional(v.string()),
        labels: v.nullish(labelsSchema),
    }),
});

export type KubernetesObject = v.InferOutput<typeof objectSchema>;

/** Kinds whose rollout Clowder waits for, drawn on the canvas as services. */
export const WORKLOAD_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet"]);

// Workloads whose pods should carry the resource label too, so their logs can be found.
// A spec holding a pod template, like a Deployment's or a CronJob's `jobTemplate.spec`.
const podSpecSchema = v.looseObject({
    template: v.looseObject({
        metadata: v.nullish(v.looseObject({ labels: v.nullish(labelsSchema) }), {}),
    }),
});

const workloadSchema = v.looseObject({ spec: podSpecSchema });

// Kinds Stop scales to zero; CronJobs are suspended instead, DaemonSets can't be stopped.
const REPLICATED_KINDS = new Set(["Deployment", "StatefulSet"]);

const autoscalerSchema = v.looseObject({
    spec: v.looseObject({
        scaleTargetRef: v.looseObject({ kind: v.string(), name: v.string() }),
    }),
});

/** `Kind/name` of each workload a HorizontalPodAutoscaler in `objects` scales. */
export function autoscaledWorkloads(objects: KubernetesObject[]) {
    return new Set(
        objects.flatMap((object) => {
            const parsed =
                object.kind === "HorizontalPodAutoscaler"
                    ? v.safeParse(autoscalerSchema, object)
                    : null;

            if (!parsed?.success) return [];

            const { kind, name } = parsed.output.spec.scaleTargetRef;

            return [`${kind}/${name}`];
        }),
    );
}

/** Why Stop can't take a resource's workloads to zero, or undefined when it can. */
export function stopBlocker(objects: KubernetesObject[]) {
    const autoscaled = autoscaledWorkloads(objects);

    for (const object of objects) {
        if (object.kind === "DaemonSet")
            return `${objectName(object)} runs on every node and can't be stopped.`;

        if (REPLICATED_KINDS.has(object.kind) && autoscaled.has(objectName(object)))
            return `${objectName(object)} is scaled by a HorizontalPodAutoscaler.`;
    }

    return undefined;
}

const cronJobSchema = v.looseObject({
    spec: v.looseObject({ jobTemplate: v.looseObject({ spec: podSpecSchema }) }),
});

// A StatefulSet's claim templates, and whether its controller may delete the claims they make.
const statefulSetSchema = v.looseObject({
    persistentVolumeClaimRetentionPolicy: v.nullish(
        v.looseObject({ whenDeleted: v.nullish(v.string()), whenScaled: v.nullish(v.string()) }),
    ),
    volumeClaimTemplates: v.nullish(
        v.array(
            v.looseObject({
                metadata: v.nullish(v.looseObject({ labels: v.nullish(labelsSchema) }), {}),
            }),
        ),
    ),
});

/**
 * Labels a StatefulSet's claim templates, so the claims its controller makes can be found and kept
 * as volume cards. Refuses a retention policy that deletes them: only a volume card's delete may.
 */
function labelClaims(
    object: KubernetesObject,
    spec: v.InferOutput<typeof podSpecSchema>,
    labels: Record<string, string>,
) {
    const parsed = v.safeParse(statefulSetSchema, spec);

    // The API server reports a malformed StatefulSet better than Clowder could.
    if (!parsed.success) return spec;

    const { persistentVolumeClaimRetentionPolicy: policy, volumeClaimTemplates } = parsed.output;

    if (policy?.whenDeleted === "Delete" || policy?.whenScaled === "Delete")
        throw new ManifestError(
            `${objectName(object)} deletes its PersistentVolumeClaims through persistentVolumeClaimRetentionPolicy. Remove the policy: Clowder keeps volumes until their card is deleted.`,
        );

    if (!volumeClaimTemplates) return spec;

    return {
        ...spec,
        volumeClaimTemplates: volumeClaimTemplates.map((template) => ({
            ...template,
            metadata: { ...template.metadata, labels: { ...template.metadata.labels, ...labels } },
        })),
    };
}

function labelPods(spec: v.InferOutput<typeof podSpecSchema>, labels: Record<string, string>) {
    const { template } = spec;

    return {
        ...spec,
        template: {
            ...template,
            metadata: { ...template.metadata, labels: { ...template.metadata.labels, ...labels } },
        },
    };
}

/** `Kind/name`, as objects are named in logs and errors. */
export function objectName(object: KubernetesObject) {
    return `${object.kind}/${object.metadata.name}`;
}

/**
 * The workload label for the pods `object` starts: workloads and CronJobs only. A bare Job's pod
 * template can't change once applied, and a name past 63 characters can't be a label value; their
 * pods are matched by name instead.
 */
function workloadLabel(object: KubernetesObject): Record<string, string> {
    const { name } = object.metadata;
    const labelled = WORKLOAD_KINDS.has(object.kind) || object.kind === "CronJob";

    return labelled && name.length <= 63 ? { [WORKLOAD_LABEL]: name } : {};
}

/**
 * The namespace an environment's resources deploy into: the one picked for it
 * (`environments.namespace`), or one named after its id. Production's id is its project's.
 */
export function environmentNamespace(environmentId: string, picked?: string | null) {
    return picked ?? `clowder-${environmentId.toLowerCase()}`;
}

/** The YAML documents of a manifests file, with their file modes as Kubernetes reads them. */
export function parseManifestDocuments(text: string) {
    return YAML.parseAllDocuments(text).map((document) => readOctalModes(document));
}

/**
 * Parses multi-document YAML into Kubernetes objects. Empty documents are skipped; lists,
 * `generateName` and duplicates are rejected, since Clowder tracks every object by kind and name.
 */
export function parseManifests(text: string): KubernetesObject[] {
    const objects: KubernetesObject[] = [];
    const seen = new Set<string>();

    for (const [index, document] of parseManifestDocuments(text).entries()) {
        const position = `Document ${index + 1}`;

        if (document.errors.length > 0)
            throw new ManifestError(`${position} isn't valid YAML: ${document.errors[0]!.message}`);

        const value = document.toJS();

        if (value === null || value === undefined) continue;

        const parsed = v.safeParse(objectSchema, value);

        if (!parsed.success)
            throw new ManifestError(
                `${position} isn't a Kubernetes object: it needs apiVersion, kind and metadata.name.`,
            );

        const object = parsed.output;

        if (!API_VERSION.test(object.apiVersion))
            throw new ManifestError(
                `${objectName(object)} has an invalid apiVersion "${object.apiVersion}".`,
            );

        if (
            object.metadata.name === "." ||
            object.metadata.name === ".." ||
            /[/\\?#\s\p{Cc}]/u.test(object.metadata.name)
        )
            throw new ManifestError(
                `${objectName(object)} has an invalid metadata.name "${object.metadata.name}".`,
            );

        if (object.kind.endsWith("List"))
            throw new ManifestError(
                `${position} is a ${object.kind}; write each object as its own document.`,
            );

        const key = `${object.apiVersion}/${objectName(object)}`;

        if (seen.has(key)) throw new ManifestError(`${objectName(object)} is defined twice.`);
        seen.add(key);

        // The canvas and logs know a workload by its name alone, as its pods are named.
        if (WORKLOAD_KINDS.has(object.kind)) {
            const twin = objects.find(
                (other) =>
                    WORKLOAD_KINDS.has(other.kind) && other.metadata.name === object.metadata.name,
            );

            if (twin)
                throw new ManifestError(
                    `${objectName(twin)} and ${objectName(object)} share a name; give each workload its own.`,
                );
        }

        objects.push(object);
    }

    return objects;
}

/**
 * The objects as Clowder applies them: in `namespace`, labelled with the resource (pod and claim
 * templates too), and workloads' pods with their workload. An object naming another namespace is
 * rejected rather than moved.
 *
 * Deployments and StatefulSets that leave out `replicas` get `replicas: 1`, and CronJobs that leave
 * out `suspend` get `suspend: false`: the defaults, so nothing rolls out, but the forced apply now
 * owns them and the next deploy undoes a Stop. Workloads an autoscaler scales are left alone.
 */
export function prepareObjects(
    objects: KubernetesObject[],
    namespace: string,
    resourceId: string,
): KubernetesObject[] {
    const labels = { [MANAGED_BY_LABEL]: "clowder", [RESOURCE_LABEL]: resourceId };
    const autoscaled = autoscaledWorkloads(objects);

    return objects.map((object) => {
        const { namespace: written } = object.metadata;

        if (written !== undefined && written !== namespace)
            throw new ManifestError(
                `${objectName(object)} sets namespace "${written}"; leave it out, Clowder deploys into the project's namespace.`,
            );

        const prepared: KubernetesObject = {
            ...object,
            metadata: {
                ...object.metadata,
                namespace,
                labels: { ...object.metadata.labels, ...labels },
            },
        };

        const workload = v.safeParse(workloadSchema, prepared);

        if (workload.success) {
            const labelled = labelPods(workload.output.spec, {
                ...labels,
                ...workloadLabel(object),
            });

            const spec =
                REPLICATED_KINDS.has(object.kind) && !autoscaled.has(objectName(object))
                    ? { replicas: 1, ...labelled }
                    : labelled;

            return {
                ...prepared,
                spec: object.kind === "StatefulSet" ? labelClaims(object, spec, labels) : spec,
            };
        }

        const cronJob = v.safeParse(cronJobSchema, prepared);

        if (!cronJob.success) return prepared;

        const { spec } = cronJob.output;

        return {
            ...prepared,
            spec: {
                suspend: false,
                ...spec,
                jobTemplate: {
                    ...spec.jobTemplate,
                    spec: labelPods(spec.jobTemplate.spec, { ...labels, ...workloadLabel(object) }),
                },
            },
        };
    });
}
