import { createHmac, hkdfSync } from "node:crypto";
import * as v from "valibot";
import { appSecret } from "@clowder/config/env";
import { referenceResourceId, VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { ManifestError, objectName, type KubernetesObject } from "./manifests";

// `{{ <resourceId>.KEY }}` in container env. A resolved value never lands in a workload: it goes
// into the resource's own Secret, which the env entry reads through `secretKeyRef`.

/** On pod templates whose env reads the Secret: changes when a resolved value does, so pods restart. */
export const REFERENCES_ANNOTATION = "clowder.run/references";

const envSchema = v.looseObject({ name: v.string(), value: v.nullish(v.string()) });

const containerSchema = v.looseObject({
    name: v.string(),
    env: v.nullish(v.array(envSchema)),
});

const podSchema = v.looseObject({
    metadata: v.nullish(
        v.looseObject({ annotations: v.nullish(v.record(v.string(), v.string())) }),
    ),
    spec: v.looseObject({
        containers: v.array(containerSchema),
        initContainers: v.nullish(v.array(containerSchema)),
    }),
});

// Deployments, StatefulSets, DaemonSets, ReplicaSets and Jobs.
const templatedSchema = v.looseObject({ spec: v.looseObject({ template: podSchema }) });

const cronJobSchema = v.looseObject({
    spec: v.looseObject({
        jobTemplate: v.looseObject({ spec: v.looseObject({ template: podSchema }) }),
    }),
});

/** The object's pod (template), narrowed in place so edits land in `object`. */
function podOf(object: KubernetesObject) {
    if (v.is(templatedSchema, object)) return object.spec.template;

    if (v.is(cronJobSchema, object)) return object.spec.jobTemplate.spec.template;

    if (object.kind === "Pod" && v.is(podSchema, object)) return object;
}

/** Every container env entry, init containers included, with its object and container. */
export function containerEnv(objects: KubernetesObject[]) {
    return objects.flatMap((object) => {
        const pod = podOf(object);

        if (!pod) return [];

        return [...(pod.spec.initContainers ?? []), ...pod.spec.containers].flatMap((container) =>
            (container.env ?? []).map((entry) => ({ object, pod, container, entry })),
        );
    });
}

function hasReference(value: string | null | undefined): value is string {
    return value !== undefined && value !== null && value.search(VARIABLE_REFERENCE) !== -1;
}

/** Every container env `value` that holds a `{{ x.KEY }}` reference. */
export function extractReferences(objects: KubernetesObject[]) {
    return containerEnv(objects).flatMap(({ object, container, entry }) =>
        hasReference(entry.value)
            ? [
                  {
                      object: objectName(object),
                      container: container.name,
                      key: entry.name,
                      text: entry.value,
                  },
              ]
            : [],
    );
}

/**
 * Rewrites each env entry holding references to read them from `clowder-refs-<resourceId>`, and
 * returns the objects with that Secret first, so it exists before any pod needs it. `resolved` is
 * keyed by `<resourceId>.<KEY>`. A reference anywhere else, which would deploy as literal text,
 * throws; only real resource ids count there, so `{{ $labels.instance }}` in configs keeps working.
 */
export function applyReferences(
    objects: KubernetesObject[],
    resolved: Record<string, string>,
    resourceId: string,
): KubernetesObject[] {
    const rewritten = structuredClone(objects);
    const name = `clowder-refs-${resourceId}`;
    const data: Record<string, string> = {};
    const pods = new Set<v.InferOutput<typeof podSchema>>();

    for (const { pod, container, entry } of containerEnv(rewritten)) {
        if (!hasReference(entry.value)) continue;

        const generated: {
            name: string;
            valueFrom: { secretKeyRef: { name: string; key: string } };
        }[] = [];

        const text = entry.value;

        // Each reference becomes `$(CLOWDER_REF_<n>)`, which Kubernetes expands from an entry
        // inserted before this one, so the user's own `$(NAME)` in the value keeps working.
        const value = text.replaceAll(
            VARIABLE_REFERENCE,
            (reference, id: string, key: string, offset: number) => {
                const found = resolved[`${referenceResourceId(id)}.${key}`];

                if (found === undefined)
                    throw new ManifestError(`Unresolved variable reference ${reference}.`);

                // Positional, since newer clusters allow env names a Secret key can't hold.
                const index = Object.keys(data).length;
                const envName = `CLOWDER_REF_${index}`;

                data[`ref-${index}`] = Buffer.from(found).toString("base64");
                generated.push({
                    name: envName,
                    valueFrom: { secretKeyRef: { name, key: `ref-${index}` } },
                });

                // Kubernetes reads `$$` as an escaped `$`, so an odd run of `$` right before
                // the reference would swallow it: `$` + `$(X)` must become `$$` + `$(X)`.
                const dollars = /\$*$/u.exec(text.slice(0, offset))?.[0].length ?? 0;

                return `${dollars % 2 ? "$" : ""}$(${envName})`;
            },
        );

        const [single] = generated;

        if (single && generated.length === 1 && value === `$(${single.name})`) {
            delete entry.value;
            entry.valueFrom = single.valueFrom;
        } else {
            const env = container.env ?? [];
            const taken = generated.find((item) => env.some((other) => other.name === item.name));

            if (taken)
                throw new ManifestError(
                    `Container ${container.name} defines ${taken.name}, which Clowder needs for its variable references; rename it.`,
                );

            entry.value = value;
            env.splice(env.indexOf(entry), 0, ...generated);
        }

        pods.add(pod);
    }

    for (const [reference, id = ""] of JSON.stringify(rewritten).matchAll(VARIABLE_REFERENCE))
        if (referenceResourceId(id))
            throw new ManifestError(
                `${reference} only works as the value of a container env entry; it would deploy as literal text here.`,
            );

    if (pods.size === 0) return rewritten;

    // Keyed, so whoever can read the workload can't test guesses of the values against it.
    const digestKey = hkdfSync(
        "sha256",
        appSecret(),
        "",
        `clowder/kubernetes-references/v1/${resourceId}`,
        32,
    );

    const digest = createHmac("sha256", Buffer.from(digestKey))
        .update(JSON.stringify(data))
        .digest("hex");

    for (const pod of pods)
        pod.metadata = {
            ...pod.metadata,
            annotations: { ...pod.metadata?.annotations, [REFERENCES_ANNOTATION]: digest },
        };

    const secret: KubernetesObject = {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name },
        type: "Opaque",
        data,
    };

    return [secret, ...rewritten];
}
