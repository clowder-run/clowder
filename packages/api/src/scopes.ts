import { defineMeta, ORPCError, type AnyProcedure } from "@orpc/server";
import type { ScopeAction, ScopeDomain } from "@clowder/db/api-key-scopes";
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
