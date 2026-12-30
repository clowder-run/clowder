import type { Database } from "@clowder/db";
import { s3Buckets, s3Connections, type S3BucketStatus } from "@clowder/db/schema/index";
import { decryptResourceSettings, type ResourceSettings } from "@clowder/db/secret-column";
import { s3BucketTarget, type S3ConnectionRecord } from "@clowder/s3";
import { eq, inArray, sql } from "drizzle-orm";
import {
    ComposeVariableError,
    assertNoComposeReference,
    composeServiceVariables,
    composeVariables,
    resourceComposePrefix,
    resourceEnv,
    resourceEnvOrEmpty,
    serviceVariable,
    type VariableReferences,
} from "@clowder/uncloud/compose";
import { previewCompose } from "@clowder/uncloud/preview";
import { formatEnvValue, parseEnv } from "@clowder/config/env-lines";
import { referenceResourceId, VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { parseManifests, environmentNamespace } from "@clowder/kubernetes/manifests";
import { applyReferences, containerEnv, extractReferences } from "@clowder/kubernetes/references";
import { manifestServices } from "@clowder/kubernetes/services";

export type ReferenceTarget = {
    id: string;
    name: string;
    slug: string;
    projectId: string;
    environmentId: string;
    /** The Kubernetes namespace picked for its environment; unset for the generated one. */
    namespace?: string | null;
    projectName: string;
    // "manifests" exposes its container env; anything else its Compose and Variables.
    type?: string;
    // Read through `resourceEnv` and `resourceComposePrefix`.
    settings: ResourceSettings;
    // Last deployed spec, so built-in hosts match what is running.
    spec: string;
    // Saved draft, for keys the deployed spec doesn't have yet, like a service moved in.
    draftSpec?: string;
    // Set on bucket resources, which expose their S3 settings instead of Compose variables.
    bucket?: {
        name: string;
        status: S3BucketStatus;
        encryptedCredentials: string | null;
        connection: S3ConnectionRecord;
    };
};

// Named like the bucket's Variables tab.
const BUCKET_KEYS = [
    "S3_ACCESS_KEY_ID",
    "S3_BUCKET",
    "S3_ENDPOINT",
    "S3_FORCE_PATH_STYLE",
    "S3_REGION",
    "S3_SECRET_ACCESS_KEY",
];

function bucketVariables(target: ReferenceTarget, bucket: NonNullable<ReferenceTarget["bucket"]>) {
    if (bucket.status !== "ready")
        throw new ComposeVariableError(`Bucket "${target.name}" is not ready yet.`);

    const s3 = s3BucketTarget(bucket.connection, target.id, bucket.encryptedCredentials);

    return {
        S3_ACCESS_KEY_ID: s3.credentials.accessKey,
        S3_BUCKET: bucket.name,
        S3_ENDPOINT: s3.endpoint,
        S3_FORCE_PATH_STYLE: String(s3.forcePathStyle),
        S3_REGION: s3.region,
        S3_SECRET_ACCESS_KEY: s3.credentials.secretKey,
    } satisfies Record<string, string>;
}

/**
 * The `.env` text a resource's references live in: its Variables, or for manifests, one line per
 * container env value in `spec` that holds one. Manifests that don't parse hold none; deploying
 * them reports why.
 */
export function referenceEnv(
    resource: { type?: string | null; settings: unknown },
    spec: string | null,
) {
    if (resource.type !== "manifests") return resourceEnv(resource);

    let references: ReturnType<typeof extractReferences>;

    try {
        references = extractReferences(parseManifests(spec ?? ""));
    } catch {
        return "";
    }

    // Only the references themselves, so no value needs quoting a `.env` can't do.
    return references
        .map(
            ({ text }, index) =>
                `R${index}=${formatEnvValue((text.match(VARIABLE_REFERENCE) ?? []).join(" "))}`,
        )
        .join("\n");
}

/**
 * Compose, database, manifests and bucket resources a reference may point at: same cluster, never internal projects.
 * The cluster scope is the tenancy boundary, since env text can hold any UUID.
 * With `ids`, also every resource those reference in turn, since a chained reference
 * resolves through each of them.
 */
type QueryDb = Pick<Database, "select" | "execute">;

export async function referenceTargets(db: QueryDb, clusterId: string, ids?: string[]) {
    if (!ids) return queryTargets(db, clusterId);

    const found = new Map<string, ReferenceTarget>();
    const asked = new Set(ids);

    for (let wanted = ids; wanted.length > 0;) {
        for (const row of await queryTargets(db, clusterId, wanted)) found.set(row.id, row);

        const referenced = new Set([...found.values()].flatMap(targetReferences));

        wanted = [...referenced.difference(asked)];

        for (const id of wanted) asked.add(id);
    }

    return [...found.values()];
}

/** The targets `ids` reach among `targets`, their own references included, as `referenceTargets` finds them. */
export function reachableTargets(targets: ReferenceTarget[], ids: string[]) {
    const reached = new Set(ids);

    // A Set also visits what's added while it's walked.
    for (const id of reached) {
        const target = targets.find((candidate) => candidate.id === id);

        if (target) for (const next of targetReferences(target)) reached.add(next);
    }

    return targets.filter((target) => reached.has(target.id));
}

function targetReferences(target: ReferenceTarget) {
    try {
        return referencedResourceIds(referenceEnv(target, target.spec));
    } catch {
        // Unreadable Variables reference nothing; resolving them reports the error.
        return [];
    }
}

async function queryTargets(db: QueryDb, clusterId: string, ids?: string[]) {
    const idFilter = ids
        ? sql`AND r.id = ANY(ARRAY[${sql.join(
              ids.map((id) => sql`${id}::uuid`),
              sql`, `,
          )}])`
        : sql``;

    const { rows } = await db.execute<ReferenceTarget & { preview: boolean }>(
        sql`SELECT r.id, r.name, r.slug, r.project_id AS "projectId",
                r.environment_id AS "environmentId", e.namespace, p.name AS "projectName", r.type, r.settings,
                coalesce(r.spec, r.draft_spec, '') AS spec,
                coalesce(r.draft_spec, r.spec, '') AS "draftSpec",
                e.pull_request IS NOT NULL AS preview
         FROM resources r
         JOIN projects p ON p.id = r.project_id
         JOIN environments e ON e.id = r.environment_id
         WHERE p.cluster_id = ${clusterId}::uuid
           AND p.is_internal IS NOT TRUE
           AND r.type IN ('compose', 'database', 'manifests', 'bucket')
           -- A bucket without its S3 row has no settings to expose; never fall back to its env.
           AND (r.type <> 'bucket' OR EXISTS (SELECT 1 FROM s3_buckets b WHERE b.resource_id = r.id))
           ${idFilter}
         ORDER BY p.name, r.created_at`,
    );

    // Raw SQL skips the column type that decrypts the Variables.
    for (const row of rows) row.settings = decryptResourceSettings(row.settings);

    // What a preview runs, so its public domains aren't the ones it was forked with.
    for (const row of rows)
        if (row.preview) {
            row.spec = previewCompose(row.spec);
            row.draftSpec = previewCompose(row.draftSpec ?? "");
        }

    // Resources without a bucket row match nothing here.
    const buckets = await db
        .select({ bucket: s3Buckets, connection: s3Connections })
        .from(s3Buckets)
        .innerJoin(s3Connections, eq(s3Buckets.connectionId, s3Connections.id))
        .where(
            inArray(
                s3Buckets.resourceId,
                rows.map((row) => row.id),
            ),
        );

    for (const { bucket, connection } of buckets) {
        const row = rows.find((candidate) => candidate.id === bucket.resourceId);

        if (row)
            row.bucket = {
                name: bucket.name,
                status: bucket.status,
                encryptedCredentials: bucket.encryptedCredentials,
                connection,
            };
    }

    return rows;
}

/** Resource ids referenced by `.env` values; comments never count. */
export function referencedResourceIds(envText: string) {
    const ids = new Set<string>();

    for (const value of Object.values(parseEnv(envText)))
        for (const [, id = ""] of (value ?? "").matchAll(VARIABLE_REFERENCE)) {
            const resourceId = referenceResourceId(id);

            if (resourceId) ids.add(resourceId);
        }

    return [...ids];
}

/** Where a referenceable key comes from, so pickers can group them like the Variables tab. */
export type ReferenceSource = "variables" | "compose" | "clowder";

function readVariables(target: ReferenceTarget, domain?: string, references?: VariableReferences) {
    const prefix = resourceComposePrefix(target);

    const identity = {
        projectId: target.projectId,
        projectName: target.projectName,
        resourceId: target.id,
        resourceName: target.name,
    };

    let env: string;
    let variables: Record<string, string>;

    try {
        env = resourceEnv(target);
        variables = composeVariables(target.spec, env, prefix, domain, references, identity);
    } catch (error) {
        const reason = error instanceof Error ? error.message : "Invalid variables.";

        throw new ComposeVariableError(`Unable to read variables from "${target.name}": ${reason}`);
    }

    let compose: Record<string, string> = {};

    try {
        compose = composeServiceVariables(target.spec, env, prefix, domain, references, identity);
    } catch {
        // A Compose file that cannot deploy only loses its own keys; Variables still resolve.
    }

    return { variables, compose };
}

/**
 * A manifests target's variables: `CLOWDER_*` identity, `<WORKLOAD>_INTERNAL_HOST` for workloads a
 * Service selects, and each container env `value`, the first container setting a key winning.
 * With `references`, the target's own references in those values are filled in.
 */
function manifestVariables(target: ReferenceTarget, references?: VariableReferences) {
    let objects: ReturnType<typeof parseManifests>;
    let services: ReturnType<typeof manifestServices>;

    try {
        objects = parseManifests(target.spec);
        services = manifestServices(
            target.spec,
            environmentNamespace(target.environmentId, target.namespace),
        );
    } catch (error) {
        const reason = error instanceof Error ? error.message : "Invalid manifests.";

        throw new ComposeVariableError(`Unable to read variables from "${target.name}": ${reason}`);
    }

    const hosts = services.flatMap(({ name, internalHostname }): [string, string][] =>
        internalHostname ? [[`${serviceVariable(name)}_INTERNAL_HOST`, internalHostname]] : [],
    );

    const builtins = {
        ...Object.fromEntries(hosts),
        CLOWDER_PROJECT_NAME: target.projectName,
        CLOWDER_PROJECT_ID: target.projectId,
        CLOWDER_RESOURCE_NAME: target.name,
        CLOWDER_RESOURCE_ID: target.id,
    };

    const env: Record<string, string> = {};

    // An unresolved reference stays as text, so resolving it reports why.
    const fill = (value: string) =>
        value.replaceAll(
            VARIABLE_REFERENCE,
            (reference, id: string, key: string) =>
                references?.[`${referenceResourceId(id)}.${key}`] ?? reference,
        );

    for (const { entry } of containerEnv(objects))
        if (entry.value !== undefined && entry.value !== null)
            env[entry.name] ??= fill(entry.value);

    return { builtins, env };
}

/**
 * Variables a target exposes to references: built-ins, its own resolved `.env`, and what its
 * Compose `environment` sets. Variables win a shared key, though the container sees Compose's.
 * Manifests expose `manifestVariables`, their env winning a shared key; buckets their S3 settings.
 */
export function referenceVariables(
    target: ReferenceTarget,
    domain?: string,
    references?: VariableReferences,
): VariableReferences {
    if (target.bucket) return bucketVariables(target, target.bucket);

    if (target.type === "manifests") {
        const { builtins, env } = manifestVariables(target, references);

        return { ...builtins, ...env };
    }

    const { variables, compose } = readVariables(target, domain, references);

    return { ...compose, ...variables };
}

/** Keys a picker offers, by source. Draft keys count too, since references fall back to the draft. */
export function referenceKeys(target: ReferenceTarget) {
    if (target.bucket) return BUCKET_KEYS.map((key) => ({ key, source: "clowder" as const }));

    const keys = new Map<string, ReferenceSource>();
    const specs = new Set([target.spec, target.draftSpec ?? target.spec]);

    if (target.type === "manifests") {
        for (const spec of specs)
            try {
                const { builtins, env } = manifestVariables({ ...target, spec });

                for (const key of Object.keys({ ...builtins, ...env }))
                    keys.set(key, key in env ? "variables" : "clowder");
            } catch {
                // Manifests that don't parse only lose their keys.
            }

        return sortedKeys(keys);
    }

    const own = parseEnv(resourceEnvOrEmpty(target));

    for (const spec of specs) {
        let read: ReturnType<typeof readVariables>;

        try {
            // Keys only, so any domain satisfies `${CLOWDER_DOMAIN:?}`.
            read = readVariables({ ...target, spec }, "clowder-domain.invalid");
        } catch {
            continue;
        }

        for (const key of Object.keys({ ...read.compose, ...read.variables }))
            keys.set(key, key in own ? "variables" : key in read.variables ? "clowder" : "compose");
    }

    // Unreadable Compose still leaves the target's own Variables to offer.
    if (keys.size === 0) for (const key of Object.keys(own)) keys.set(key, "variables");

    return sortedKeys(keys);
}

function sortedKeys(keys: Map<string, ReferenceSource>) {
    return Array.from(keys, ([key, source]) => ({ key, source })).toSorted((a, b) =>
        a.key < b.key ? -1 : 1,
    );
}

function draftVariable(
    target: ReferenceTarget,
    key: string,
    domain?: string,
    references?: VariableReferences,
) {
    if (!target.draftSpec || target.draftSpec === target.spec) return undefined;

    try {
        return referenceVariables({ ...target, spec: target.draftSpec }, domain, references)[key];
    } catch {
        // A broken draft only loses the fallback; the deployed spec already answered.
        return undefined;
    }
}

/**
 * Resolve every `{{ <resourceId>.<KEY> }}` in `envText` (owned by `resourceId`) against `targets`.
 * A target's own references resolve first, so a pooler can hand on its database's credentials;
 * `chain` holds the resources already being resolved. A target with a reference that can't resolve,
 * say one that loops back, still answers its other keys; only a value built on that reference
 * fails, with the reason.
 */
export function resolveReferences(
    envText: string,
    targets: ReferenceTarget[],
    domain?: string,
    resourceId?: string,
    chain: string[] = [],
    /** Collects references that can't resolve, which then stay text, instead of throwing. */
    broken?: Map<string, Error>,
): VariableReferences {
    const references: VariableReferences = {};

    const variables = new Map<
        string,
        {
            values: Record<string, string>;
            nested?: VariableReferences;
            broken?: Map<string, Error>;
            failure?: Error;
        }
    >();

    const through = resourceId ? [...chain, resourceId] : chain;

    for (const value of Object.values(parseEnv(envText)))
        for (const [reference, rawId = "", key = ""] of (value ?? "").matchAll(
            VARIABLE_REFERENCE,
        )) {
            const id = referenceResourceId(rawId);

            try {
                if (!id)
                    throw new ComposeVariableError(
                        `Invalid variable reference ${reference}. Pick the resource after typing {{ so it is saved as {{ <resourceId>.KEY }}.`,
                    );

                const target = targets.find((candidate) => candidate.id === id);

                // Targets are queried by referenced id, so a self-reference finds its own resource here.
                if (id === resourceId)
                    throw new ComposeVariableError(
                        target?.type === "manifests"
                            ? `${reference} points at this resource itself. Write the value directly, or use $(${key}) to read an env entry set earlier in the same container.`
                            : `${reference} points at this resource itself. Use \${${key}} instead.`,
                    );

                if (!target)
                    throw new ComposeVariableError(
                        `Variable reference ${reference} points to a resource that does not exist on this cluster.`,
                    );

                let read = variables.get(id);

                if (!read) {
                    if (through.includes(id))
                        throw new ComposeVariableError(
                            `${reference} leads back to "${target.name}", which references it in turn. Break the cycle in one of them.`,
                        );

                    try {
                        const broken = new Map<string, Error>();

                        const nested = resolveReferences(
                            referenceEnv(target, target.spec),
                            targets,
                            domain,
                            id,
                            through,
                            broken,
                        );

                        read = {
                            values: referenceVariables(target, domain, nested),
                            nested,
                            broken,
                        };
                    } catch (error) {
                        if (!(error instanceof ComposeVariableError)) throw error;
                        read = { values: referenceVariables(target, domain), failure: error };
                    }

                    variables.set(id, read);
                }

                // A service moved into the target resolves before the target deploys it, so the
                // resource it left can deploy first. Keys that exist when deployed never change.
                const resolved =
                    read.values[key] ?? draftVariable(target, key, domain, read.nested);

                if (resolved === undefined)
                    throw new ComposeVariableError(
                        `Resource "${target.name}" has no variable ${key}.`,
                    );

                const [unresolved] = resolved.match(VARIABLE_REFERENCE) ?? [];

                if (unresolved)
                    throw (
                        read.broken?.get(unresolved) ??
                        read.failure ??
                        new ComposeVariableError(
                            `"${target.name}".${key} is itself a reference that cannot be resolved.`,
                        )
                    );

                references[`${id}.${key}`] = resolved;
            } catch (error) {
                if (!broken || !(error instanceof ComposeVariableError)) throw error;

                broken.set(reference, error);
                references[`${id}.${key}`] = reference;
            }
        }

    return references;
}

/** Deploy-time check: broken `.env` references or references in Compose throw ComposeVariableError. */
export async function checkVariableReferences(
    db: QueryDb,
    clusterId: string,
    resourceId: string,
    compose: string,
    envText: string,
) {
    assertNoComposeReference(compose);
    const ids = referencedResourceIds(envText);

    const targets = ids.length > 0 ? await referenceTargets(db, clusterId, ids) : [];

    // The worker fetches the real domain; any value satisfies `${CLOWDER_DOMAIN:?}` here.
    resolveReferences(envText, targets, "clowder-domain.invalid", resourceId);
}

/**
 * Resolves the references in a manifests resource's container env, keyed by `<resourceId>.<KEY>`.
 * A broken one throws ComposeVariableError.
 */
export async function resolveManifestReferences(
    db: QueryDb,
    clusterId: string,
    resourceId: string,
    spec: string,
) {
    const envText = referenceEnv({ type: "manifests", settings: null }, spec);
    const ids = referencedResourceIds(envText);

    const targets = ids.length > 0 ? await referenceTargets(db, clusterId, ids) : [];

    return resolveReferences(envText, targets, undefined, resourceId);
}

/**
 * Deploy-time check for manifests: a broken reference throws ComposeVariableError, and one
 * outside a container env value throws ManifestError.
 */
export async function checkManifestReferences(
    db: QueryDb,
    clusterId: string,
    resourceId: string,
    spec: string,
) {
    const resolved = await resolveManifestReferences(db, clusterId, resourceId, spec);

    applyReferences(parseManifests(spec), resolved, resourceId);
}
