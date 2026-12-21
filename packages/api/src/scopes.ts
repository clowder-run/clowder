import { parseEnv } from "node:util";
import { defineMeta, ORPCError, type AnyProcedure } from "@orpc/server";
import { referenceResourceId, VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import type { Database } from "@clowder/db";
import type { ScopeAction, ScopeDomain } from "@clowder/db/api-key-scopes";
import { referenceTargets, type ReferenceTarget } from "@clowder/workflows/references";
import { inArray, sql, type AnyColumn, type SQL } from "drizzle-orm";
import * as v from "valibot";

import { declaredFields } from "./audit";
import type { ApiKeyContext } from "./context";

export type ScopeMeta = {
    domain: ScopeDomain;
    action: string;
    /** True for org-wide operations (like creating a new project) disallowed on targeted keys. */
    orgWideOnly?: boolean;
};

const [scopeMeta, getScopeMeta] = defineMeta("scope", (incoming: ScopeMeta) => incoming);

/** Tags a procedure with the API key scope required to call it. */
export function scope<D extends ScopeDomain>(
    domain: D,
    action: ScopeAction<D>,
    options?: { orgWideOnly?: boolean },
) {
    return scopeMeta({ domain, action, ...options });
}

export { getScopeMeta };

/** Whether an API key has the permission scope required by `meta`. */
export function hasScope(apiKey: ApiKeyContext, meta: ScopeMeta): boolean {
    if (meta.orgWideOnly && apiKey.targets?.scope === "selected") return false;

    const permissions = apiKey.permissions ?? null;

    if (permissions === null) return true;

    const granted: readonly string[] | undefined = permissions[meta.domain];

    return granted ? granted.includes(meta.action) : false;
}

/** Allowed project IDs for a targeted key, or `null` when the key can access all projects. */
export function allowedProjectIds(apiKey: ApiKeyContext | null | undefined): string[] | null {
    if (!apiKey || !apiKey.targets || apiKey.targets.scope === "all") return null;

    return [...apiKey.targets.projects.keys()];
}

/**
 * Allowed environment IDs for `projectId`, or `null` when the key can access every environment
 * in that project. Returns an empty array when the key cannot access the project at all.
 */
export function allowedEnvironmentIds(
    apiKey: ApiKeyContext | null | undefined,
    projectId: string,
): string[] | null {
    if (!apiKey || !apiKey.targets || apiKey.targets.scope === "all") return null;

    const environments = apiKey.targets.projects.get(projectId);

    if (environments === undefined) return [];

    if (environments === null) return null;

    return [...environments];
}

export function canAccessProject(
    apiKey: ApiKeyContext | null | undefined,
    projectId: string,
): boolean {
    if (!apiKey || !apiKey.targets || apiKey.targets.scope === "all") return true;

    return apiKey.targets.projects.has(projectId);
}

/** True when the key has access to every environment of `projectId` (not just a subset). */
export function canAccessWholeProject(
    apiKey: ApiKeyContext | null | undefined,
    projectId: string,
): boolean {
    if (!apiKey || !apiKey.targets || apiKey.targets.scope === "all") return true;

    return apiKey.targets.projects.get(projectId) === null;
}

export function canAccessEnvironment(
    apiKey: ApiKeyContext | null | undefined,
    projectId: string,
    environmentId: string,
): boolean {
    if (!apiKey || !apiKey.targets || apiKey.targets.scope === "all") return true;

    const environments = apiKey.targets.projects.get(projectId);

    if (environments === undefined) return false;

    return environments === null || environments.has(environmentId);
}

export function assertProjectAccess(
    apiKey: ApiKeyContext | null | undefined,
    projectId: string,
): void {
    if (!canAccessProject(apiKey, projectId))
        throw new ORPCError("FORBIDDEN", {
            message: "This API key doesn't have access to this project.",
        });
}

/** For project-wide mutations (renaming/deleting a project, creating environments, preview settings). */
export function assertWholeProjectAccess(
    apiKey: ApiKeyContext | null | undefined,
    projectId: string,
): void {
    if (!canAccessWholeProject(apiKey, projectId))
        throw new ORPCError("FORBIDDEN", {
            message: "This API key is restricted to specific environments of this project.",
        });
}

export function assertEnvironmentAccess(
    apiKey: ApiKeyContext | null | undefined,
    projectId: string,
    environmentId: string,
): void {
    if (!canAccessEnvironment(apiKey, projectId, environmentId))
        throw new ORPCError("FORBIDDEN", {
            message: "This API key doesn't have access to this environment.",
        });
}

/** SQL condition restricting a `projects.id` column to the key's allowed projects. */
export function allowedProjectsCondition(
    apiKey: ApiKeyContext | null | undefined,
    column: AnyColumn,
): SQL | undefined {
    const ids = allowedProjectIds(apiKey);

    if (ids === null) return undefined;

    if (ids.length === 0) return sql`false`;

    return inArray(column, ids);
}

/** SQL condition restricting an `environments.id` column within `projectId`. */
export function allowedEnvironmentsCondition(
    apiKey: ApiKeyContext | null | undefined,
    projectId: string,
    column: AnyColumn,
): SQL | undefined {
    const ids = allowedEnvironmentIds(apiKey, projectId);

    if (ids === null) return undefined;

    if (ids.length === 0) return sql`false`;

    return inArray(column, ids);
}

const uuid = v.pipe(v.string(), v.uuid(), v.toLowerCase());

const idFields = v.record(v.string(), v.fallback(v.optional(uuid), undefined));

/**
 * Enforces target access on declared `projectId`/`toProjectId` and `environmentId`/`toEnvironmentId`
 * inputs before a handler runs. Handlers that resolve a project/environment from a child ID (like
 * `resourceId` or `deploymentId`) still call `assertEnvironmentAccess` after loading the row.
 */
export function enforceTargetInput<TInput>(
    apiKey: ApiKeyContext,
    procedure: AnyProcedure,
    rawInput: TInput,
): void {
    if (!apiKey.targets || apiKey.targets.scope === "all") return;

    const parsed = v.safeParse(idFields, rawInput);

    if (!parsed.success) return;

    const declared = new Set(declaredFields(procedure["~orpc"].inputSchemas));
    const fields = parsed.output;

    const projectId = declared.has("projectId") ? fields.projectId : undefined;
    const environmentId = declared.has("environmentId") ? fields.environmentId : undefined;
    const toProjectId = declared.has("toProjectId") ? fields.toProjectId : undefined;
    const toEnvironmentId = declared.has("toEnvironmentId") ? fields.toEnvironmentId : undefined;

    if (projectId) {
        assertProjectAccess(apiKey, projectId);

        if (environmentId) assertEnvironmentAccess(apiKey, projectId, environmentId);
    }

    if (toProjectId) {
        assertProjectAccess(apiKey, toProjectId);

        if (toEnvironmentId) assertEnvironmentAccess(apiKey, toProjectId, toEnvironmentId);
    }
}

type ReferenceTargetAccess = Pick<ReferenceTarget, "id" | "projectId" | "environmentId" | "type">;

/** Whether an API key may resolve values (including secrets) from a referenced resource. */
export function canReadReferenceTarget(
    apiKey: ApiKeyContext | null | undefined,
    target: ReferenceTargetAccess,
    ownResourceId?: string,
): boolean {
    if (!apiKey) return true;

    if (ownResourceId && target.id === ownResourceId) return true;

    if (!canAccessEnvironment(apiKey, target.projectId, target.environmentId)) return false;

    if (target.type === "bucket")
        return hasScope(apiKey, { domain: "buckets", action: "credentials" });

    return hasScope(apiKey, { domain: "resources", action: "read" });
}

/** Whether an API key may list autocomplete keys for a reference target (keys only, no values). */
export function canListReferenceTarget(
    apiKey: ApiKeyContext | null | undefined,
    target: ReferenceTargetAccess,
): boolean {
    if (!apiKey) return true;

    if (!canAccessEnvironment(apiKey, target.projectId, target.environmentId)) return false;

    if (target.type === "bucket") return hasScope(apiKey, { domain: "buckets", action: "read" });

    return hasScope(apiKey, { domain: "resources", action: "read" });
}

/** Rejects when any direct or transitive reference target is outside the API key's grants. */
export function assertReferenceTargetsAccessible(
    apiKey: ApiKeyContext | null | undefined,
    targets: readonly ReferenceTargetAccess[],
    ownResourceId?: string,
): void {
    if (!apiKey) return;

    for (const target of targets) {
        if (!canReadReferenceTarget(apiKey, target, ownResourceId))
            throw new ORPCError("FORBIDDEN", {
                message: "This API key doesn't have access to a referenced resource.",
            });
    }
}

function referenceTokensByVariable(envText: string): Map<string, Set<string>> {
    const byVar = new Map<string, Set<string>>();

    for (const [varName, value] of Object.entries(parseEnv(envText))) {
        for (const [, rawId = "", key = ""] of (value ?? "").matchAll(VARIABLE_REFERENCE)) {
            const id = referenceResourceId(rawId);

            if (!id) continue;

            let refs = byVar.get(varName);

            if (!refs) {
                refs = new Set();
                byVar.set(varName, refs);
            }

            refs.add(`${id}.${key}`);
        }
    }

    return byVar;
}

/**
 * Ensures an API key cannot introduce a new `{{ resourceId.KEY }}` reference pointing at a
 * resource or bucket it cannot read (directly or transitively). Pre-existing unchanged variable
 * references set up by an owner stay allowed so routine edits to other variables don't break.
 */
export async function assertWrittenReferencesAllowed(
    db: Pick<Database, "select" | "execute">,
    apiKey: ApiKeyContext | null | undefined,
    clusterId: string,
    nextEnvText: string,
    previousEnvText = "",
    ownResourceId?: string,
): Promise<void> {
    if (!apiKey) return;

    const nextByVar = referenceTokensByVariable(nextEnvText);

    if (nextByVar.size === 0) return;

    const previousByVar = previousEnvText ? referenceTokensByVariable(previousEnvText) : new Map();
    const newIds = new Set<string>();

    for (const [varName, refs] of nextByVar) {
        const existing = previousByVar.get(varName);

        for (const ref of refs) {
            if (existing?.has(ref)) continue;

            const id = ref.slice(0, ref.indexOf("."));

            if (!ownResourceId || id !== ownResourceId) newIds.add(id);
        }
    }

    if (newIds.size === 0) return;

    const targets = await referenceTargets(db, clusterId, [...newIds]);
    assertReferenceTargetsAccessible(apiKey, targets, ownResourceId);
}
