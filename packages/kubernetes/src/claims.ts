import * as v from "valibot";
import { deleteObject, resourcePath, type ResourceType } from "./apply";
import { KubernetesApiError, type KubernetesClient } from "./client";
import {
    MANAGED_BY_LABEL,
    ManifestError,
    parseManifests,
    RESOURCE_LABEL,
    type KubernetesObject,
} from "./manifests";

// PersistentVolumeClaims on the cluster: the ones Clowder keeps when manifests drop them or a
// resource is deleted, and what deleting or resizing one depends on.

const CLAIMS: ResourceType = {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    plural: "persistentvolumeclaims",
    namespaced: true,
};

const claimListSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({
                name: v.string(),
                labels: v.optional(v.record(v.string(), v.string()), {}),
                deletionTimestamp: v.optional(v.string()),
            }),
        }),
    ),
});

const podVolumesSchema = v.object({
    volumes: v.optional(
        v.array(
            v.object({ persistentVolumeClaim: v.optional(v.object({ claimName: v.string() })) }),
        ),
        [],
    ),
});

const podListSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({ name: v.string(), deletionTimestamp: v.optional(v.string()) }),
            spec: podVolumesSchema,
            status: v.optional(v.object({ phase: v.optional(v.string()) }), {}),
        }),
    ),
});

const storageClassesSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({
                name: v.string(),
                annotations: v.optional(v.record(v.string(), v.string()), {}),
            }),
            allowVolumeExpansion: v.optional(v.boolean(), false),
        }),
    ),
});

const claimTemplatesSchema = v.object({
    spec: v.object({
        volumeClaimTemplates: v.optional(
            v.array(v.object({ metadata: v.object({ name: v.string() }) })),
            [],
        ),
    }),
});

// The pod spec of any object with a pod template (any kind, a CronJob's too) or of a bare Pod.
const podSpecSchema = v.union([
    v.pipe(
        v.object({ spec: v.object({ template: v.object({ spec: podVolumesSchema }) }) }),
        v.transform((object) => object.spec.template.spec),
    ),
    v.pipe(
        v.object({
            spec: v.object({
                jobTemplate: v.object({
                    spec: v.object({ template: v.object({ spec: podVolumesSchema }) }),
                }),
            }),
        }),
        v.transform((object) => object.spec.jobTemplate.spec.template.spec),
    ),
    v.pipe(
        v.object({ kind: v.literal("Pod"), spec: podVolumesSchema }),
        v.transform((object) => object.spec),
    ),
]);

// A StatefulSet's claim templates with their labels, the rest of it kept as it is.
const labelledTemplatesSchema = v.looseObject({
    spec: v.looseObject({
        volumeClaimTemplates: v.array(
            v.looseObject({
                metadata: v.looseObject({
                    name: v.string(),
                    labels: v.optional(v.record(v.string(), v.string())),
                }),
            }),
        ),
    }),
});

/**
 * `statefulSet`, prepared, as it can be applied over the one on the cluster: `volumeClaimTemplates`
 * can't change, so a claim template an earlier build applied without the resource label keeps the
 * labels it has. `labelClaim` labels its claims instead.
 */
export async function keepClaimTemplates(
    client: KubernetesClient,
    type: ResourceType,
    statefulSet: KubernetesObject,
    signal?: AbortSignal,
): Promise<KubernetesObject> {
    const prepared = v.safeParse(labelledTemplatesSchema, statefulSet);

    if (!prepared.success) return statefulSet;

    let live: v.InferOutput<typeof labelledTemplatesSchema>;

    try {
        live = await client.json(
            labelledTemplatesSchema,
            "GET",
            resourcePath(type, statefulSet.metadata.namespace ?? "", statefulSet.metadata.name),
            { signal },
        );
    } catch (error) {
        // Not applied yet, it takes the labelled templates. Applied without templates, the apply
        // says they can't change.
        if (
            (error instanceof KubernetesApiError && error.status === 404) ||
            error instanceof v.ValiError
        )
            return statefulSet;

        throw error;
    }

    const unlabelled = new Map(
        live.spec.volumeClaimTemplates.flatMap(({ metadata }) =>
            metadata.labels?.[RESOURCE_LABEL] ? [] : [[metadata.name, metadata.labels] as const],
        ),
    );

    return {
        ...statefulSet,
        spec: {
            ...prepared.output.spec,
            volumeClaimTemplates: prepared.output.spec.volumeClaimTemplates.map((template) =>
                unlabelled.has(template.metadata.name)
                    ? {
                          ...template,
                          // Left out when the applied template has none, as JSON drops undefined.
                          metadata: {
                              ...template.metadata,
                              labels: unlabelled.get(template.metadata.name),
                          },
                      }
                    : template,
            ),
        },
    };
}

/** Labels a claim as `resourceId`'s, as a labelled claim template would have made it. */
export async function labelClaim(
    client: KubernetesClient,
    namespace: string,
    name: string,
    resourceId: string,
    signal?: AbortSignal,
) {
    await client.send(
        "PATCH",
        `${resourcePath(CLAIMS, namespace, name)}?fieldManager=clowder-claims`,
        {
            contentType: "application/merge-patch+json",
            body: JSON.stringify({
                metadata: {
                    labels: { [MANAGED_BY_LABEL]: "clowder", [RESOURCE_LABEL]: resourceId },
                },
            }),
            signal,
        },
    );
}

/**
 * The claims in `namespace` that aren't being deleted, with the resource whose label each carries.
 * Claims a StatefulSet's controller makes carry it too, from their labelled claim template.
 */
export async function namespaceClaims(
    client: KubernetesClient,
    namespace: string,
    signal?: AbortSignal,
) {
    const { items } = await client.json(claimListSchema, "GET", resourcePath(CLAIMS, namespace), {
        signal,
    });

    return items.flatMap(({ metadata }) =>
        metadata.deletionTimestamp
            ? []
            : [{ name: metadata.name, resourceId: metadata.labels[RESOURCE_LABEL] }],
    );
}

/**
 * Whether `objects` define the claim `name`: as a PersistentVolumeClaim, or through a StatefulSet's
 * claim template, whose claims are `<template>-<statefulset>-<ordinal>`.
 */
export function definesClaim(objects: KubernetesObject[], name: string) {
    return objects.some((object) => {
        if (object.kind === "PersistentVolumeClaim") return object.metadata.name === name;

        const parsed =
            object.kind === "StatefulSet" ? v.safeParse(claimTemplatesSchema, object) : null;

        return (parsed?.success ? parsed.output.spec.volumeClaimTemplates : []).some((template) => {
            const prefix = `${template.metadata.name}-${object.metadata.name}-`;

            return name.startsWith(prefix) && /^\d+$/u.test(name.slice(prefix.length));
        });
    });
}

/**
 * Whether the manifests `spec` define the claim `name` or name it in a pod's volumes, mounted by any
 * container or none; false for ones that don't parse.
 */
export function manifestsUseClaim(spec: string, name: string) {
    try {
        const objects = parseManifests(spec);

        return (
            definesClaim(objects, name) ||
            objects.some((object) => {
                const pod = v.safeParse(podSpecSchema, object);

                return (
                    pod.success &&
                    pod.output.volumes.some(
                        (volume) => volume.persistentVolumeClaim?.claimName === name,
                    )
                );
            })
        );
    } catch (error) {
        if (error instanceof ManifestError) return false;

        throw error;
    }
}

/** The pod that still mounts the claim `name`; undefined when none does. */
export async function claimUser(
    client: KubernetesClient,
    namespace: string,
    name: string,
    signal?: AbortSignal,
) {
    const { items } = await client.json(
        podListSchema,
        "GET",
        `/api/v1/namespaces/${namespace}/pods`,
        { signal },
    );

    // A finished or terminating pod lets go of the claim on its own.
    return items.find(
        (pod) =>
            !pod.metadata.deletionTimestamp &&
            pod.status.phase !== "Succeeded" &&
            pod.status.phase !== "Failed" &&
            pod.spec.volumes.some((volume) => volume.persistentVolumeClaim?.claimName === name),
    )?.metadata.name;
}

/** Deletes a claim and so its data, without waiting for it to go; one already gone is fine. */
export async function deleteClaim(
    client: KubernetesClient,
    namespace: string,
    name: string,
    signal?: AbortSignal,
) {
    await deleteObject(client, CLAIMS, namespace, name, 0, signal);
}

/** The cluster's StorageClasses: which is the default, and which let a claim grow. */
export async function storageClasses(client: KubernetesClient, signal?: AbortSignal) {
    const { items } = await client.json(
        storageClassesSchema,
        "GET",
        "/apis/storage.k8s.io/v1/storageclasses",
        { signal },
    );

    // The admission plugin still honours the beta annotation older clusters carry.
    return items.map(({ metadata, allowVolumeExpansion }) => ({
        name: metadata.name,
        isDefault:
            metadata.annotations["storageclass.kubernetes.io/is-default-class"] === "true" ||
            metadata.annotations["storageclass.beta.kubernetes.io/is-default-class"] === "true",
        expandable: allowVolumeExpansion,
    }));
}
