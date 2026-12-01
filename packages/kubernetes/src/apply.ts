import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";
import { KubernetesApiError, type KubernetesClient } from "./client";
import {
    MANAGED_BY_LABEL,
    ManifestError,
    objectName,
    RESOURCE_LABEL,
    type KubernetesObject,
} from "./manifests";

const FIELD_MANAGER = "clowder";

const resourceListSchema = v.object({
    resources: v.array(
        v.object({
            name: v.string(),
            kind: v.string(),
            namespaced: v.boolean(),
            verbs: v.optional(v.array(v.string()), []),
        }),
    ),
});

const groupListSchema = v.object({
    groups: v.array(v.object({ preferredVersion: v.object({ groupVersion: v.string() }) })),
});

const listSchema = v.object({
    items: v.array(
        v.object({
            metadata: v.object({
                name: v.string(),
                managedFields: v.optional(
                    v.array(v.object({ manager: v.string(), operation: v.optional(v.string()) })),
                    [],
                ),
            }),
        }),
    ),
});

const existingSchema = v.object({
    metadata: v.object({ labels: v.optional(v.record(v.string(), v.string()), {}) }),
});

/** Where the API serves one kind: `/apis/apps/v1/namespaces/<ns>/deployments`. */
export type ResourceType = {
    apiVersion: string;
    kind: string;
    plural: string;
    namespaced: boolean;
};

/**
 * Looks kinds up in the API server's discovery documents, so custom resources work like built-in
 * ones. One per deploy: the cache lives as long as the returned function.
 */
export function discovery(client: KubernetesClient, signal?: AbortSignal) {
    const lists = new Map<string, Promise<v.InferOutput<typeof resourceListSchema> | null>>();

    return async (apiVersion: string, kind: string): Promise<ResourceType | null> => {
        let list = lists.get(apiVersion);

        if (!list) {
            list = client
                .json(resourceListSchema, "GET", groupPath(apiVersion), { signal })
                .catch((error: Error) => {
                    if (error instanceof KubernetesApiError && error.status === 404) return null;

                    throw error;
                });
            lists.set(apiVersion, list);
        }

        // Subresources such as `deployments/scale` share their parent's kind.
        const resource = (await list)?.resources.find(
            (entry) => entry.kind === kind && !entry.name.includes("/"),
        );

        return resource
            ? { apiVersion, kind, plural: resource.name, namespaced: resource.namespaced }
            : null;
    };
}

export type Discovery = ReturnType<typeof discovery>;

/**
 * Identifies a kind across its API versions but not across groups, which may share a plural:
 * `apps/deployments`, `/services` for the core group.
 */
export function resourceKey(type: ResourceType) {
    const group = type.apiVersion.includes("/") ? type.apiVersion.split("/")[0] : "";

    return `${group}/${type.plural}`;
}

function groupPath(apiVersion: string) {
    return apiVersion.includes("/") ? `/apis/${apiVersion}` : `/api/${apiVersion}`;
}

/** The collection path for a type in `namespace`, or the object's path when `name` is given. */
export function resourcePath(type: ResourceType, namespace: string, name?: string) {
    const collection = `${groupPath(type.apiVersion)}/namespaces/${namespace}/${type.plural}`;

    return name ? `${collection}/${encodeURIComponent(name)}` : collection;
}

/**
 * Each object's type; unknown and cluster-scoped kinds, and one object written twice under
 * different versions of its API, are rejected before anything is applied.
 */
export async function resolveTypes(discover: Discovery, objects: KubernetesObject[]) {
    const types: ResourceType[] = [];
    const seen = new Set<string>();

    for (const object of objects) {
        const type = await discover(object.apiVersion, object.kind);

        if (!type)
            throw new ManifestError(
                `The cluster doesn't serve ${object.kind} in ${object.apiVersion}; install its CRD first.`,
            );

        if (!type.namespaced)
            throw new ManifestError(
                `${objectName(object)} is cluster-scoped; Clowder only deploys objects inside the project's namespace.`,
            );

        const key = `${resourceKey(type)}/${object.metadata.name}`;

        if (seen.has(key)) throw new ManifestError(`${objectName(object)} is defined twice.`);
        seen.add(key);
        types.push(type);
    }

    return types;
}

/**
 * Every namespaced kind the cluster serves that can be listed and deleted, in each API group's
 * preferred version. Pruning looks through all of them, so objects a failed deploy created are
 * found even when no manifest names their kind any more.
 */
export async function prunableTypes(client: KubernetesClient, signal?: AbortSignal) {
    const { groups } = await client.json(groupListSchema, "GET", "/apis", { signal });
    const versions = ["v1", ...groups.map((group) => group.preferredVersion.groupVersion)];

    const lists = await Promise.all(
        versions.map((apiVersion) =>
            client
                .json(resourceListSchema, "GET", groupPath(apiVersion), { signal })
                .then(({ resources }) =>
                    resources.flatMap((resource): ResourceType[] =>
                        resource.namespaced &&
                        !resource.name.includes("/") &&
                        resource.verbs.includes("list") &&
                        resource.verbs.includes("delete")
                            ? [
                                  {
                                      apiVersion,
                                      kind: resource.kind,
                                      plural: resource.name,
                                      namespaced: true,
                                  },
                              ]
                            : [],
                    ),
                )
                .catch((error: Error) => {
                    // An aggregated API that is down (often metrics.k8s.io) can't hold our objects now.
                    if (error instanceof KubernetesApiError) return [];

                    throw error;
                }),
        ),
    );

    return lists.flat();
}

/** Creates the project's namespace, or leaves it as it is. */
export async function ensureNamespace(
    client: KubernetesClient,
    namespace: string,
    signal?: AbortSignal,
) {
    await client.send(
        "PATCH",
        `/api/v1/namespaces/${namespace}?fieldManager=${FIELD_MANAGER}&force=true`,
        {
            contentType: "application/apply-patch+yaml",
            body: JSON.stringify({
                apiVersion: "v1",
                kind: "Namespace",
                metadata: { name: namespace, labels: { [MANAGED_BY_LABEL]: "clowder" } },
            }),
            signal,
        },
    );
}

/**
 * Throws when the object already exists but belongs to another resource or wasn't made by
 * Clowder, so a deploy never takes over something it doesn't own.
 */
export async function assertOwnable(
    client: KubernetesClient,
    type: ResourceType,
    object: KubernetesObject,
    resourceId: string,
    signal?: AbortSignal,
) {
    const namespace = object.metadata.namespace ?? "";

    try {
        const existing = await client.json(
            existingSchema,
            "GET",
            resourcePath(type, namespace, object.metadata.name),
            { signal },
        );

        const owner = existing.metadata.labels[RESOURCE_LABEL];

        if (owner === resourceId) return;

        throw new ManifestError(
            owner
                ? `${objectName(object)} already belongs to another resource in this project. Rename it.`
                : `${objectName(object)} already exists in ${namespace} and wasn't deployed by Clowder. Rename it or delete the existing one.`,
        );
    } catch (error) {
        if (error instanceof KubernetesApiError && error.status === 404) return;

        throw error;
    }
}

/** Server-side apply as Clowder's field manager, taking over fields someone changed by hand. */
export async function applyObject(
    client: KubernetesClient,
    type: ResourceType,
    object: KubernetesObject,
    signal?: AbortSignal,
) {
    await client.send(
        "PATCH",
        `${resourcePath(type, object.metadata.namespace ?? "", object.metadata.name)}?fieldManager=${FIELD_MANAGER}&force=true`,
        { contentType: "application/apply-patch+yaml", body: JSON.stringify(object), signal },
    );
}

/**
 * Names of a resource's objects of one type that Clowder applied and the cluster still has.
 * Server-side apply records Clowder as a manager of those, so objects controllers made, like a
 * Deployment's ReplicaSets and pods, aren't counted although they inherit the label, while an
 * applied object a manifest gave an owner still is.
 */
export async function labelledNames(
    client: KubernetesClient,
    type: ResourceType,
    namespace: string,
    resourceId: string,
    signal?: AbortSignal,
) {
    const selector = encodeURIComponent(`${RESOURCE_LABEL}=${resourceId}`);

    try {
        const { items } = await client.json(
            listSchema,
            "GET",
            `${resourcePath(type, namespace)}?labelSelector=${selector}`,
            { signal },
        );

        return items.flatMap(({ metadata }) =>
            metadata.managedFields.some(
                (field) => field.manager === FIELD_MANAGER && field.operation === "Apply",
            )
                ? [metadata.name]
                : [],
        );
    } catch (error) {
        // The namespace or the kind's CRD is gone, or the token can't list (so couldn't have
        // created) this kind: there's nothing of this resource to find.
        if (error instanceof KubernetesApiError && (error.status === 404 || error.status === 403))
            return [];

        throw error;
    }
}

/**
 * Deletes an object in the foreground and waits until it is gone. A Deployment only disappears
 * once its pods have stopped, so a replacement never mounts the same volume while they still run.
 * False when it is still terminating after `timeoutMs`.
 */
export async function deleteObject(
    client: KubernetesClient,
    type: ResourceType,
    namespace: string,
    name: string,
    timeoutMs: number,
    signal?: AbortSignal,
) {
    const path = resourcePath(type, namespace, name);
    const deadline = Date.now() + timeoutMs;

    try {
        await client.send("DELETE", path, {
            contentType: "application/json",
            body: JSON.stringify({ propagationPolicy: "Foreground" }),
            signal,
        });

        while (Date.now() < deadline) {
            await client.send("GET", path, { signal });
            await delay(1_000, undefined, { signal });
        }

        return false;
    } catch (error) {
        if (error instanceof KubernetesApiError && error.status === 404) return true;

        throw error;
    }
}
