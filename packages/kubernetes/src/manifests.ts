import * as v from "valibot";
import YAML from "yaml";

/** Set on every object Clowder applies, so it can find and prune them later. */
export const MANAGED_BY_LABEL = "app.kubernetes.io/managed-by";

export const RESOURCE_LABEL = "clowder.run/resource";

/** A manifest the user wrote can't be deployed; the message says why. */
export class ManifestError extends Error {}

const labelsSchema = v.record(v.string(), v.string());

const objectSchema = v.looseObject({
    apiVersion: v.pipe(v.string(), v.nonEmpty()),
    kind: v.pipe(v.string(), v.nonEmpty()),
    metadata: v.looseObject({
        name: v.pipe(v.string(), v.nonEmpty()),
        namespace: v.optional(v.string()),
        labels: v.optional(labelsSchema),
    }),
});

export type KubernetesObject = v.InferOutput<typeof objectSchema>;

/** Kinds whose rollout Clowder waits for, drawn on the canvas as services. */
export const WORKLOAD_KINDS = new Set(["Deployment", "StatefulSet", "DaemonSet"]);

// Workloads whose pods should carry the resource label too, so their logs can be found.
// A spec holding a pod template, like a Deployment's or a CronJob's `jobTemplate.spec`.
const podSpecSchema = v.looseObject({
    template: v.looseObject({
        metadata: v.optional(v.looseObject({ labels: v.optional(labelsSchema) }), {}),
    }),
});

const workloadSchema = v.looseObject({ spec: podSpecSchema });

const cronJobSchema = v.looseObject({
    spec: v.looseObject({ jobTemplate: v.looseObject({ spec: podSpecSchema }) }),
});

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

/** The namespace a project's resources deploy into. */
export function projectNamespace(projectId: string) {
    return `clowder-${projectId.toLowerCase()}`;
}

/**
 * Parses multi-document YAML into Kubernetes objects. Empty documents are skipped; lists,
 * `generateName` and duplicates are rejected, since Clowder tracks every object by kind and name.
 */
export function parseManifests(text: string): KubernetesObject[] {
    const objects: KubernetesObject[] = [];
    const seen = new Set<string>();

    for (const [index, document] of YAML.parseAllDocuments(text).entries()) {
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
 * The objects as Clowder applies them: in `namespace`, labelled with the resource (pod templates
 * too). An object naming another namespace is rejected rather than moved.
 */
export function prepareObjects(
    objects: KubernetesObject[],
    namespace: string,
    resourceId: string,
): KubernetesObject[] {
    const labels = { [MANAGED_BY_LABEL]: "clowder", [RESOURCE_LABEL]: resourceId };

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

        if (workload.success) return { ...prepared, spec: labelPods(workload.output.spec, labels) };

        const cronJob = v.safeParse(cronJobSchema, prepared);

        if (!cronJob.success) return prepared;

        const { spec } = cronJob.output;

        return {
            ...prepared,
            spec: {
                ...spec,
                jobTemplate: {
                    ...spec.jobTemplate,
                    spec: labelPods(spec.jobTemplate.spec, labels),
                },
            },
        };
    });
}
