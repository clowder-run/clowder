import * as v from "valibot";
import { deleteObject, resourcePath, type ResourceType } from "./apply";
import type { KubernetesClient } from "./client";
import { RESOURCE_LABEL, type KubernetesObject } from "./manifests";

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

const podListSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({ name: v.string(), deletionTimestamp: v.optional(v.string()) }),
            spec: v.object({
                volumes: v.optional(
                    v.array(
                        v.object({
                            persistentVolumeClaim: v.optional(v.object({ claimName: v.string() })),
                        }),
                    ),
                    [],
                ),
            }),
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
