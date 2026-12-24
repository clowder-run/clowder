import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";
import { KubernetesApiError, type KubernetesClient } from "./client";
import {
    API_VERSION,
    MANAGED_BY_LABEL,
    ManifestError,
    objectName,
    RESOURCE_LABEL,
    type KubernetesObject,
} from "./manifests";

const FIELD_MANAGER = "clowder";

const PRUNABLE_TYPES_TTL_MS = 5 * 60_000;

const MAX_PRUNABLE_CACHE_ENTRIES = 128;

const prunableTypesCache = new Map<string, { types: ResourceType[]; expiresAt: number }>();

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

const jobTemplateSchema = v.looseObject({
    spec: v.looseObject({
        template: v.looseObject({
            metadata: v.nullish(
                v.looseObject({ labels: v.nullish(v.record(v.string(), v.string())) }),
            ),
        }),
    }),
});

const rulesReviewSchema = v.object({
    status: v.object({
        incomplete: v.boolean(),
        resourceRules: v.array(
            v.object({
                verbs: v.array(v.string()),
                apiGroups: v.optional(v.array(v.string()), []),
                resources: v.optional(v.array(v.string()), []),
            }),
        ),
    }),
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
    if (!API_VERSION.test(apiVersion))
        throw new ManifestError(`Invalid apiVersion "${apiVersion}".`);

    return apiVersion.includes("/") ? `/apis/${apiVersion}` : `/api/${apiVersion}`;
}

/** The collection path for a type in `namespace`, or the object's path when `name` is given. */
export function resourcePath(type: ResourceType, namespace: string, name?: string) {
    const collection = `${groupPath(type.apiVersion)}/namespaces/${encodeURIComponent(namespace)}/${type.plural}`;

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

function ruleAllows(
    rules: v.InferOutput<typeof rulesReviewSchema>["status"]["resourceRules"],
    group: string,
    plural: string,
    verb: string,
) {
    return rules.some(
        (rule) =>
            (rule.verbs.includes("*") || rule.verbs.includes(verb)) &&
            (rule.apiGroups.includes("*") || rule.apiGroups.includes(group)) &&
            (rule.resources.includes("*") || rule.resources.includes(plural)),
    );
}

/**
 * Every namespaced kind the cluster serves that can be listed and deleted, in each API group's
 * preferred version. Pruning looks through all of them, so objects a failed deploy created are
 * found even when no manifest names their kind any more. When `namespace` is given and RBAC
 * reports the complete rule set, types the token can't list are skipped to avoid dozens of 403
 * requests on every deploy while still letting delete fail if an owned object can't be deleted.
 */
export async function prunableTypes(
    client: KubernetesClient,
    signal?: AbortSignal,
    namespace?: string,
) {
    const cacheKey = client.cacheKey ? `${client.cacheKey}\0${namespace ?? ""}` : null;
    const cached = cacheKey ? prunableTypesCache.get(cacheKey) : undefined;

    if (cacheKey && cached && cached.expiresAt > Date.now()) {
        prunableTypesCache.delete(cacheKey);
        prunableTypesCache.set(cacheKey, cached);

        return cached.types;
    }

    const [{ groups }, rules] = await Promise.all([
        client.json(groupListSchema, "GET", "/apis", { signal }),
        namespace
            ? client
                  .json(
                      rulesReviewSchema,
                      "POST",
                      "/apis/authorization.k8s.io/v1/selfsubjectrulesreviews",
                      {
                          contentType: "application/json",
                          body: JSON.stringify({
                              apiVersion: "authorization.k8s.io/v1",
                              kind: "SelfSubjectRulesReview",
                              spec: { namespace },
                          }),
                          signal,
                      },
                  )
                  .then(({ status }) => (status.incomplete ? null : status.resourceRules))
                  .catch((error: Error) => {
                      if (error instanceof KubernetesApiError) return null;

                      throw error;
                  })
            : null,
    ]);

    const versions = [
        "v1",
        ...groups
            .map((group) => group.preferredVersion.groupVersion)
            .filter((apiVersion) => API_VERSION.test(apiVersion)),
    ];

    let complete = true;

    const lists = await Promise.all(
        versions.map((apiVersion) => {
            const group = apiVersion.includes("/") ? apiVersion.split("/")[0]! : "";

            return client
                .json(resourceListSchema, "GET", groupPath(apiVersion), { signal })
                .then(({ resources }) =>
                    resources.flatMap((resource): ResourceType[] =>
                        resource.namespaced &&
                        !resource.name.includes("/") &&
                        resource.verbs.includes("list") &&
                        resource.verbs.includes("delete") &&
                        (!rules || ruleAllows(rules, group, resource.name, "list"))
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
                    // Status 0 is the API server itself not answering, which says nothing about them.
                    if (error instanceof KubernetesApiError && error.status !== 0) {
                        complete = false;

                        return [];
                    }

                    throw error;
                });
        }),
    );

    const types = lists.flat();

    if (cacheKey && complete) {
        prunableTypesCache.delete(cacheKey);
        prunableTypesCache.set(cacheKey, { types, expiresAt: Date.now() + PRUNABLE_TYPES_TTL_MS });

        for (const oldest of prunableTypesCache.keys()) {
            if (prunableTypesCache.size <= MAX_PRUNABLE_CACHE_ENTRIES) break;

            prunableTypesCache.delete(oldest);
        }
    }

    return types;
}

/**
 * `job`, prepared, as it can be applied over an existing `Job` on the cluster: a Job's pod
 * template is immutable, so a pre-upgrade Job applied without Clowder's pod labels (e.g. with
 * `spec.template.metadata.labels: null`) keeps its template unlabelled on unchanged redeploys.
 */
export async function keepJobTemplate(
    client: KubernetesClient,
    type: ResourceType,
    job: KubernetesObject,
    signal?: AbortSignal,
): Promise<KubernetesObject> {
    const prepared = v.safeParse(jobTemplateSchema, job);

    if (!prepared.success) return job;

    let live: v.InferOutput<typeof jobTemplateSchema>;

    try {
        live = await client.json(
            jobTemplateSchema,
            "GET",
            resourcePath(type, job.metadata.namespace ?? "", job.metadata.name),
            { signal },
        );
    } catch (error) {
        if (
            (error instanceof KubernetesApiError && error.status === 404) ||
            error instanceof v.ValiError
        )
            return job;

        throw error;
    }

    if (live.spec.template.metadata?.labels?.[RESOURCE_LABEL]) return job;

    const {
        [MANAGED_BY_LABEL]: _managed,
        [RESOURCE_LABEL]: _resource,
        ...rest
    } = prepared.output.spec.template.metadata?.labels ?? {};

    return {
        ...job,
        spec: {
            ...prepared.output.spec,
            template: {
                ...prepared.output.spec.template,
                metadata: {
                    ...prepared.output.spec.template.metadata,
                    labels: Object.keys(rest).length ? rest : undefined,
                },
            },
        },
    };
}

/** Creates the project's namespace, or leaves it as it is. */
export async function ensureNamespace(
    client: KubernetesClient,
    namespace: string,
    signal?: AbortSignal,
) {
    try {
        await client.send("POST", `/api/v1/namespaces?fieldManager=${FIELD_MANAGER}`, {
            contentType: "application/json",
            body: JSON.stringify({
                apiVersion: "v1",
                kind: "Namespace",
                metadata: { name: namespace, labels: { [MANAGED_BY_LABEL]: "clowder" } },
            }),
            signal,
        });
    } catch (error) {
        // One that already exists may be the user's own, so its labels are left alone.
        if (error instanceof KubernetesApiError && error.status === 409) return;

        // Admission policies can refuse the creation before the API server sees the name is taken.
        await client
            .send("GET", `/api/v1/namespaces/${encodeURIComponent(namespace)}`, { signal })
            .catch(() => {
                throw error;
            });
    }
}

/**
 * Throws when the object already exists but belongs to another resource or wasn't made by
 * Clowder, so a deploy never takes over something it doesn't own. A claim whose resource is gone
 * (`existing` returns the ids that aren't) was kept for its data, so it can be used again.
 */
export async function assertOwnable(
    client: KubernetesClient,
    type: ResourceType,
    object: KubernetesObject,
    resourceId: string,
    existing: (resourceIds: string[]) => Promise<Set<string>>,
    signal?: AbortSignal,
) {
    const namespace = object.metadata.namespace ?? "";

    try {
        const found = await client.json(
            existingSchema,
            "GET",
            resourcePath(type, namespace, object.metadata.name),
            { signal },
        );

        const owner = found.metadata.labels[RESOURCE_LABEL];

        if (owner === resourceId) return;

        if (
            owner &&
            object.kind === "PersistentVolumeClaim" &&
            !(await existing([owner])).has(owner)
        )
            return;

        throw new ManifestError(
            owner
                ? `${objectName(object)} already belongs to another resource in this project. Rename it, or delete it from ${namespace} if that resource is gone.`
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
