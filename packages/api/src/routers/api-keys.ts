import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import {
    apiKeyScopeCatalog,
    countScopes,
    normalizePermissions,
    parseApiKeyPermissions,
    type ApiKeyPermissions,
} from "@clowder/db/api-key-scopes";
import { API_KEY_PREFIX, generateApiKey } from "@clowder/db/api-keys";
import { getOrganizationMembership } from "@clowder/db/organizations";
import { isOwner } from "@clowder/db/roles";
import {
    apiKeyEnvironments,
    apiKeyProjects,
    apikey,
    clusters,
    environments,
    projects,
} from "@clowder/db/schema/index";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../audit";
import { organizationProcedure, requireAuth } from "..";
import { unscoped } from "../scopes";

const ownerProcedure = organizationProcedure
    .meta(unscoped())
    .use(requireAuth)
    .use(async ({ context: { db, organizationId, session }, next }) => {
        const membership = await getOrganizationMembership(db, session.user.id, organizationId);

        if (!membership || !isOwner(membership.role))
            throw new ORPCError("FORBIDDEN", { message: "Only owners can manage API keys." });

        return next();
    });

const uuid = v.pipe(v.string(), v.uuid(), v.toLowerCase());

const keyName = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64));

const expirationInput = v.nullable(
    v.union([
        v.date(),
        v.pipe(
            v.string(),
            v.isoTimestamp(),
            v.transform((value) => new Date(value)),
        ),
    ]),
);

const permissionsObject = v.object({
    projects: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.projects]))),
    environments: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.environments]))),
    resources: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.resources]))),
    buckets: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.buckets]))),
    sandboxes: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.sandboxes]))),
    clusters: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.clusters]))),
    s3_connections: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.s3_connections]))),
    git_connections: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.git_connections]))),
    volumes: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.volumes]))),
    notifications: v.optional(v.array(v.picklist([...apiKeyScopeCatalog.notifications]))),
});

const permissionsInput = v.nullable(permissionsObject);

const targetInput = v.variant("scope", [
    v.object({ scope: v.literal("all") }),
    v.object({
        scope: v.literal("selected"),
        projects: v.pipe(
            v.array(
                v.object({
                    projectId: uuid,
                    /** Null allows every environment in the project, including future ones. */
                    environmentIds: v.nullable(v.pipe(v.array(uuid), v.minLength(1))),
                }),
            ),
            v.minLength(1),
        ),
    }),
]);

type TargetInput = v.InferOutput<typeof targetInput>;

type NormalizedTarget = {
    projectId: string;
    environmentIds: string[] | null;
};

/** Validates permissions: null means full access; a scoped key must grant at least one scope. */
function validatePermissions(input: ApiKeyPermissions | null): ApiKeyPermissions | null {
    const normalized = normalizePermissions(input);

    if (normalized !== null && countScopes(normalized) === 0)
        throw new ORPCError("BAD_REQUEST", {
            message: "Select at least one permission scope, or grant full access.",
        });

    return normalized;
}

/** Validates that every selected project and environment belongs to `organizationId`. */
async function validateTargets(
    db: Pick<Database, "select">,
    organizationId: string,
    targets: TargetInput,
): Promise<NormalizedTarget[]> {
    if (targets.scope === "all") return [];

    // Deduplicate projects, merging environment selections if a project appears twice.
    const byProject = new Map<string, Set<string> | null>();

    for (const item of targets.projects) {
        const existing = byProject.get(item.projectId);

        if (item.environmentIds === null || existing === null) {
            byProject.set(item.projectId, null);
            continue;
        }

        const set = existing ?? new Set<string>();

        for (const envId of item.environmentIds) set.add(envId);

        byProject.set(item.projectId, set);
    }

    const projectIds = [...byProject.keys()];

    const ownedProjects = await db
        .select({ id: projects.id })
        .from(projects)
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(
            and(
                inArray(projects.id, projectIds),
                eq(clusters.organizationId, organizationId),
                sql`${projects.isInternal} is not true`,
            ),
        );

    const ownedProjectIds = new Set(ownedProjects.map((row) => row.id));

    for (const projectId of projectIds)
        if (!ownedProjectIds.has(projectId))
            throw new ORPCError("BAD_REQUEST", {
                message: "One or more selected projects were not found in this organization.",
            });

    const requestedEnvIds = [...byProject.values()].flatMap((set) => (set ? [...set] : []));

    if (requestedEnvIds.length) {
        const envRows = await db
            .select({ id: environments.id, projectId: environments.projectId })
            .from(environments)
            .where(inArray(environments.id, requestedEnvIds));

        const envProject = new Map(envRows.map((row) => [row.id, row.projectId]));

        for (const [projectId, envSet] of byProject) {
            if (!envSet) continue;

            for (const envId of envSet)
                if (envProject.get(envId) !== projectId)
                    throw new ORPCError("BAD_REQUEST", {
                        message:
                            "One or more selected environments do not belong to their project.",
                    });
        }
    }

    return [...byProject.entries()].map(([projectId, envSet]) => ({
        projectId,
        environmentIds: envSet ? [...envSet] : null,
    }));
}

type KeyTargetSummary = {
    projectId: string;
    projectName: string;
    clusterName: string;
    allEnvironments: boolean;
    environments: { id: string; name: string }[];
};

async function loadKeyTargets(
    db: Parameters<Parameters<typeof ownerProcedure.handler>[0]>[0]["context"]["db"],
    keyIds: string[],
): Promise<Map<string, KeyTargetSummary[]>> {
    const result = new Map<string, KeyTargetSummary[]>();

    if (!keyIds.length) return result;

    const [projectRows, envRows] = await Promise.all([
        db
            .select({
                apiKeyId: apiKeyProjects.apiKeyId,
                projectId: apiKeyProjects.projectId,
                allEnvironments: apiKeyProjects.allEnvironments,
                projectName: projects.name,
                clusterName: clusters.name,
            })
            .from(apiKeyProjects)
            .innerJoin(projects, eq(apiKeyProjects.projectId, projects.id))
            .innerJoin(clusters, eq(projects.clusterId, clusters.id))
            .where(inArray(apiKeyProjects.apiKeyId, keyIds))
            .orderBy(asc(projects.name)),
        db
            .select({
                apiKeyId: apiKeyEnvironments.apiKeyId,
                projectId: apiKeyEnvironments.projectId,
                environmentId: apiKeyEnvironments.environmentId,
                environmentName: environments.name,
            })
            .from(apiKeyEnvironments)
            .innerJoin(environments, eq(apiKeyEnvironments.environmentId, environments.id))
            .where(inArray(apiKeyEnvironments.apiKeyId, keyIds))
            .orderBy(
                sql`case when ${environments.id} = ${environments.projectId} then 0 else 1 end`,
                asc(environments.createdAt),
            ),
    ]);

    const envsByKeyProject = new Map<string, { id: string; name: string }[]>();

    for (const row of envRows) {
        const composite = `${row.apiKeyId}:${row.projectId}`;
        const list = envsByKeyProject.get(composite) ?? [];
        list.push({ id: row.environmentId, name: row.environmentName });
        envsByKeyProject.set(composite, list);
    }

    for (const row of projectRows) {
        const list = result.get(row.apiKeyId) ?? [];

        list.push({
            projectId: row.projectId,
            projectName: row.projectName,
            clusterName: row.clusterName,
            allEnvironments: row.allEnvironments,
            environments: row.allEnvironments
                ? []
                : (envsByKeyProject.get(`${row.apiKeyId}:${row.projectId}`) ?? []),
        });

        result.set(row.apiKeyId, list);
    }

    return result;
}

const auditApiKeyFields = v.object({
    permissions: v.fallback(v.optional(permissionsInput), undefined),
    targets: v.fallback(v.optional(targetInput), undefined),
    expiresAt: v.fallback(v.optional(expirationInput), undefined),
});

/** Safe, secret-free audit summary of scope, target, and expiration changes on an API key. */
function summarizeApiKeyAudit(includeDefaults: boolean) {
    return <TInput>(rawInput: TInput): Record<string, string | number | boolean> | null => {
        const parsed = v.safeParse(auditApiKeyFields, rawInput);

        if (!parsed.success) return null;

        const { permissions, targets, expiresAt } = parsed.output;
        const summary: Record<string, string | number | boolean> = {};

        if (permissions !== undefined || includeDefaults) {
            const normalized = normalizePermissions(permissions ?? null);

            if (normalized === null) summary.permissions = "full";
            else {
                const scopes = Object.entries(normalized).flatMap(([domain, actions]) =>
                    (actions ?? []).map((action) => `${domain}:${action}`),
                );

                summary.permissions = scopes.length ? scopes.join(", ") : "none";
            }
        }

        if (targets !== undefined || includeDefaults) {
            const effective = targets ?? { scope: "all" as const };
            summary.targetScope = effective.scope;

            if (effective.scope === "selected") {
                const projectIds = new Set(effective.projects.map((project) => project.projectId));
                summary.targetProjects = projectIds.size;
            }
        }

        if (expiresAt !== undefined)
            summary.expiresAt = expiresAt === null ? "never" : expiresAt.toISOString();

        return Object.keys(summary).length ? summary : null;
    };
}

export const apiKeysRouter = {
    list: ownerProcedure.handler(async ({ context: { db, organizationId } }) => {
        const rows = await db
            .select({
                id: apikey.id,
                name: apikey.name,
                start: apikey.start,
                permissions: apikey.permissions,
                targetScope: apikey.targetScope,
                expiresAt: apikey.expiresAt,
                lastRequest: apikey.lastRequest,
                createdAt: apikey.createdAt,
                updatedAt: apikey.updatedAt,
            })
            .from(apikey)
            .where(eq(apikey.referenceId, organizationId))
            .orderBy(desc(apikey.createdAt));

        const selectedIds = rows
            .filter((row) => row.targetScope === "selected")
            .map((row) => row.id);

        const targetsByKey = await loadKeyTargets(db, selectedIds);
        const now = Date.now();

        return rows.map((row) => ({
            id: row.id,
            name: row.name,
            start: row.start,
            permissions: parseApiKeyPermissions(row.permissions),
            targetScope: row.targetScope,
            targets: row.targetScope === "selected" ? (targetsByKey.get(row.id) ?? []) : [],
            expiresAt: row.expiresAt,
            expired: Boolean(row.expiresAt && row.expiresAt.getTime() <= now),
            lastRequest: row.lastRequest,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
        }));
    }),

    /** Projects and environments an owner can scope an API key to. */
    listTargets: ownerProcedure.handler(async ({ context: { db, organizationId } }) => {
        const projectRows = await db
            .select({
                id: projects.id,
                name: projects.name,
                clusterName: clusters.name,
            })
            .from(projects)
            .innerJoin(clusters, eq(projects.clusterId, clusters.id))
            .where(
                and(
                    eq(clusters.organizationId, organizationId),
                    sql`${projects.isInternal} is not true`,
                ),
            )
            .orderBy(asc(projects.name));

        if (!projectRows.length) return [];

        const envRows = await db
            .select({
                id: environments.id,
                projectId: environments.projectId,
                name: environments.name,
            })
            .from(environments)
            .where(
                inArray(
                    environments.projectId,
                    projectRows.map((row) => row.id),
                ),
            )
            .orderBy(
                sql`case when ${environments.id} = ${environments.projectId} then 0 else 1 end`,
                asc(environments.createdAt),
            );

        const envsByProject = Map.groupBy(envRows, (row) => row.projectId);

        return projectRows.map((project) => ({
            id: project.id,
            name: project.name,
            clusterName: project.clusterName,
            environments: (envsByProject.get(project.id) ?? []).map((env) => ({
                id: env.id,
                name: env.name,
                isProduction: env.id === project.id,
            })),
        }));
    }),

    create: ownerProcedure
        .meta(audit("api_key.create", "api_key", ["name"], summarizeApiKeyAudit(true)))
        .input(
            v.object({
                name: keyName,
                permissions: v.optional(permissionsInput, null),
                targets: v.optional(targetInput, { scope: "all" as const }),
                expiresAt: v.optional(expirationInput, null),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const now = new Date();

            if (input.expiresAt && input.expiresAt.getTime() <= now.getTime())
                throw new ORPCError("BAD_REQUEST", {
                    message: "Expiration date must be in the future.",
                });

            const permissions = validatePermissions(input.permissions);
            const normalizedTargets = await validateTargets(db, organizationId, input.targets);
            const { rawKey, hash, start } = generateApiKey();
            const id = randomUUID();

            await db.transaction(async (tx) => {
                await tx.insert(apikey).values({
                    id,
                    configId: "default",
                    name: input.name,
                    start,
                    referenceId: organizationId,
                    prefix: API_KEY_PREFIX,
                    key: hash,
                    enabled: true,
                    rateLimitEnabled: false,
                    requestCount: 0,
                    expiresAt: input.expiresAt,
                    createdAt: now,
                    updatedAt: now,
                    permissions: permissions === null ? null : JSON.stringify(permissions),
                    targetScope: input.targets.scope,
                });

                if (normalizedTargets.length) {
                    await tx.insert(apiKeyProjects).values(
                        normalizedTargets.map((target) => ({
                            apiKeyId: id,
                            projectId: target.projectId,
                            allEnvironments: target.environmentIds === null,
                        })),
                    );

                    const envValues = normalizedTargets.flatMap((target) =>
                        (target.environmentIds ?? []).map((environmentId) => ({
                            apiKeyId: id,
                            projectId: target.projectId,
                            environmentId,
                        })),
                    );

                    if (envValues.length) await tx.insert(apiKeyEnvironments).values(envValues);
                }
            });

            return {
                id,
                key: rawKey,
                start,
                name: input.name,
                permissions,
                targetScope: input.targets.scope,
                expiresAt: input.expiresAt,
                createdAt: now,
            };
        }),

    update: ownerProcedure
        .meta(audit("api_key.update", "api_key", ["name"], summarizeApiKeyAudit(false)))
        .input(
            v.object({
                keyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
                name: v.optional(keyName),
                permissions: v.optional(permissionsInput),
                targets: v.optional(targetInput),
                expiresAt: v.optional(expirationInput),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const permissions =
                input.permissions === undefined
                    ? undefined
                    : validatePermissions(input.permissions);

            const id = await db.transaction(async (tx) => {
                const [existing] = await tx
                    .select({
                        id: apikey.id,
                        expiresAt: apikey.expiresAt,
                    })
                    .from(apikey)
                    .where(and(eq(apikey.id, input.keyId), eq(apikey.referenceId, organizationId)))
                    .for("update");

                if (!existing) throw new ORPCError("NOT_FOUND", { message: "API key not found." });

                const now = new Date();

                if (
                    input.expiresAt !== undefined &&
                    input.expiresAt !== null &&
                    input.expiresAt.getTime() !== existing.expiresAt?.getTime() &&
                    input.expiresAt.getTime() <= now.getTime()
                )
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Expiration date must be in the future.",
                    });

                const normalizedTargets =
                    input.targets === undefined
                        ? undefined
                        : await validateTargets(tx, organizationId, input.targets);

                // Only write fields present in this update so concurrent partial edits never
                // restore a target or permission restriction removed by another owner.
                const updates: Partial<typeof apikey.$inferInsert> = { updatedAt: now };

                if (input.name !== undefined) updates.name = input.name;

                if (permissions !== undefined)
                    updates.permissions = permissions === null ? null : JSON.stringify(permissions);

                if (input.targets !== undefined) updates.targetScope = input.targets.scope;

                if (input.expiresAt !== undefined) updates.expiresAt = input.expiresAt;

                await tx.update(apikey).set(updates).where(eq(apikey.id, existing.id));

                if (input.targets !== undefined) {
                    await tx.delete(apiKeyProjects).where(eq(apiKeyProjects.apiKeyId, existing.id));

                    if (normalizedTargets?.length) {
                        await tx.insert(apiKeyProjects).values(
                            normalizedTargets.map((target) => ({
                                apiKeyId: existing.id,
                                projectId: target.projectId,
                                allEnvironments: target.environmentIds === null,
                            })),
                        );

                        const envValues = normalizedTargets.flatMap((target) =>
                            (target.environmentIds ?? []).map((environmentId) => ({
                                apiKeyId: existing.id,
                                projectId: target.projectId,
                                environmentId,
                            })),
                        );

                        if (envValues.length) await tx.insert(apiKeyEnvironments).values(envValues);
                    }
                }

                return existing.id;
            });

            return { id };
        }),

    delete: ownerProcedure
        .meta(audit("api_key.delete", "api_key"))
        .input(v.object({ keyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)) }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [deleted] = await db
                .delete(apikey)
                .where(and(eq(apikey.id, input.keyId), eq(apikey.referenceId, organizationId)))
                .returning({ id: apikey.id });

            if (!deleted) throw new ORPCError("NOT_FOUND", { message: "API key not found." });

            return deleted;
        }),
};
