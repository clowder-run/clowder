import { defineMeta, ORPCError, type AnyProcedure } from "@orpc/server";
import { parseEnv } from "@clowder/config/env-lines";
import { referenceResourceId, VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import type { Database } from "@clowder/db";
import type { MemberScopeAction, ScopeDomain } from "@clowder/db/api-key-scopes";
import type { ApiKeyTargets } from "@clowder/db/api-keys";
import type { Grant } from "@clowder/db/member-grants";
import { projects } from "@clowder/db/schema/index";
import { referenceTargets, type ReferenceTarget } from "@clowder/workflows/references";
import { and, eq, inArray, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import * as v from "valibot";

import { declaredFields } from "./audit";
import type { Context } from "./context";

export type ScopeMeta = {
    domain: ScopeDomain;
    action: string;
    /** True for org-wide operations (like creating a new project), which need an org-wide grant. */
    orgWideOnly?: boolean;
};

const [scopeMeta, getScopeMeta] = defineMeta("scope", (incoming: ScopeMeta | null) => incoming);

/** Tags a procedure with the permission required to call it. Untagged ones refuse every caller. */
export function scope<D extends ScopeDomain>(
    domain: D,
    action: MemberScopeAction<D>,
    options?: { orgWideOnly?: boolean },
) {
    return scopeMeta({ domain, action, ...options });
}

/** Tags a procedure that decides itself who may call it. */
export function unscoped() {
    return scopeMeta(null);
}

export { getScopeMeta };

/** What a caller may do: an API key's one grant, or all of a member's. */
export type Access = {
    grants: readonly Grant[];
    /** Where the grants that allow the called procedure reach. */
    targets: ApiKeyTargets;
};

/** Whether any of `grants` has the permission required by `meta`, wherever it applies. */
export function hasScope(grants: readonly Grant[], meta: ScopeMeta): boolean {
    return grants.some(({ permissions, targets }) => {
        if (meta.orgWideOnly && targets.scope === "selected") return false;

        if (permissions === null) return true;

        const granted: readonly string[] = permissions[meta.domain] ?? [];

        return granted.includes(meta.action);
    });
}

/** The caller's access through the grants that have the permission `meta` needs, or any without one. */
export function accessFor(grants: readonly Grant[], meta: ScopeMeta | null | undefined): Access {
    const projects = new Map<string, ReadonlySet<string> | null>();

    for (const grant of grants) {
        if (meta && !hasScope([grant], meta)) continue;

        if (grant.targets.scope === "all") return { grants, targets: { scope: "all" } };

        for (const [projectId, environments] of grant.targets.projects) {
            const others = projects.get(projectId);

            projects.set(
                projectId,
                environments === null || others === null
                    ? null
                    : new Set([...(others ?? []), ...environments]),
            );
        }
    }

    return { grants, targets: { scope: "selected", projects } };
}

export function assertScope(grants: readonly Grant[], meta: ScopeMeta): void {
    if (hasScope(grants, meta)) return;

    const permission = `${meta.domain}:${meta.action}`;

    throw new ORPCError("FORBIDDEN", {
        message: meta.orgWideOnly
            ? `This needs the ${permission} permission for the whole organization.`
            : `This needs the ${permission} permission.`,
    });
}

/** Allowed project IDs, or `null` when the caller can access all projects. */
export function allowedProjectIds({ targets }: Access): string[] | null {
    return targets.scope === "all" ? null : [...targets.projects.keys()];
}

/**
 * Allowed environment IDs for `projectId`, or `null` when the caller can access every environment
 * in that project. Returns an empty array when they cannot access the project at all.
 */
export function allowedEnvironmentIds({ targets }: Access, projectId: string): string[] | null {
    if (targets.scope === "all") return null;

    const environments = targets.projects.get(projectId);

    if (environments === undefined) return [];

    if (environments === null) return null;

    return [...environments];
}

export function canAccessProject({ targets }: Access, projectId: string): boolean {
    return targets.scope === "all" || targets.projects.has(projectId);
}

/** True when the caller has access to every environment of `projectId` (not just a subset). */
export function canAccessWholeProject({ targets }: Access, projectId: string): boolean {
    return targets.scope === "all" || targets.projects.get(projectId) === null;
}

export function canAccessEnvironment(
    { targets }: Access,
    projectId: string,
    environmentId: string,
): boolean {
    if (targets.scope === "all") return true;

    const environments = targets.projects.get(projectId);

    if (environments === undefined) return false;

    return environments === null || environments.has(environmentId);
}

/** Whether the caller has the permission `meta` needs in one environment. */
export function hasScopeIn(
    { grants }: Access,
    meta: ScopeMeta,
    { projectId, environmentId }: { projectId: string; environmentId: string },
): boolean {
    return canAccessEnvironment(accessFor(grants, meta), projectId, environmentId);
}

export function assertProjectAccess(access: Access, projectId: string): void {
    if (!canAccessProject(access, projectId))
        throw new ORPCError("FORBIDDEN", {
            message: "You don't have access to this project.",
        });
}

/** For project-wide mutations (renaming/deleting a project, creating environments, preview settings). */
export function assertWholeProjectAccess(access: Access, projectId: string): void {
    if (!canAccessWholeProject(access, projectId))
        throw new ORPCError("FORBIDDEN", {
            message: "This needs access to every environment of this project.",
        });
}

export function assertEnvironmentAccess(
    access: Access,
    projectId: string,
    environmentId: string,
): void {
    if (!canAccessEnvironment(access, projectId, environmentId))
        throw new ORPCError("FORBIDDEN", {
            message: "You don't have access to this environment.",
        });
}

/**
 * For deleting a project, or one environment of it, with its volumes: a member also needs the
 * permission deleting a single volume takes. API keys don't, since ones made before this rule
 * delete projects without it.
 */
export function assertVolumeDeletion(
    { access, apiKey }: Pick<Context, "apiKey"> & { access: Access },
    projectId: string,
    environmentId?: string,
): void {
    if (apiKey) return;

    const volumes = accessFor(access.grants, { domain: "volumes", action: "write" });

    const allowed = environmentId
        ? canAccessEnvironment(volumes, projectId, environmentId)
        : canAccessWholeProject(volumes, projectId);

    if (!allowed)
        throw new ORPCError("FORBIDDEN", {
            message: "Deleting its volumes and their data needs the volumes:write permission.",
        });
}

/** SQL condition restricting a `projects.id` column to the caller's allowed projects. */
export function allowedProjectsCondition(access: Access, column: AnyColumn): SQL | undefined {
    const ids = allowedProjectIds(access);

    if (ids === null) return undefined;

    if (ids.length === 0) return sql`false`;

    return inArray(column, ids);
}

/** SQL condition restricting an `environments.id` column within `projectId`. */
export function allowedEnvironmentsCondition(
    access: Access,
    projectId: string,
    column: AnyColumn,
): SQL | undefined {
    const ids = allowedEnvironmentIds(access, projectId);

    if (ids === null) return undefined;

    if (ids.length === 0) return sql`false`;

    return inArray(column, ids);
}

/** SQL condition restricting rows of any project to the caller's allowed environments. */
export function allowedEnvironmentColumns(
    { targets }: Access,
    projectId: AnyColumn,
    environmentId: AnyColumn,
): SQL | undefined {
    if (targets.scope === "all") return undefined;

    const conditions = [...targets.projects].map(([id, environments]) =>
        environments === null
            ? eq(projectId, id)
            : and(eq(projectId, id), inArray(environmentId, [...environments])),
    );

    return or(...conditions) ?? sql`false`;
}

const uuid = v.pipe(v.string(), v.uuid(), v.toLowerCase());

const idFields = v.record(v.string(), v.fallback(v.optional(uuid), undefined));

/**
 * Enforces target access on declared `projectId`/`toProjectId` and `environmentId`/`toEnvironmentId`
 * inputs before a handler runs. Handlers that resolve a project/environment from a child ID (like
 * `resourceId` or `deploymentId`) still call `assertEnvironmentAccess` after loading the row.
 */
export function enforceTargetInput<TInput>(
    access: Access,
    procedure: AnyProcedure,
    rawInput: TInput,
): void {
    if (access.targets.scope === "all") return;

    const parsed = v.safeParse(idFields, rawInput);

    if (!parsed.success) return;

    const declared = new Set(declaredFields(procedure["~orpc"].inputSchemas));
    const fields = parsed.output;

    const projectId = declared.has("projectId") ? fields.projectId : undefined;
    const environmentId = declared.has("environmentId") ? fields.environmentId : undefined;
    const toProjectId = declared.has("toProjectId") ? fields.toProjectId : undefined;
    const toEnvironmentId = declared.has("toEnvironmentId") ? fields.toEnvironmentId : undefined;

    if (projectId) {
        assertProjectAccess(access, projectId);

        if (environmentId) assertEnvironmentAccess(access, projectId, environmentId);
    }

    if (toProjectId) {
        assertProjectAccess(access, toProjectId);

        if (toEnvironmentId) assertEnvironmentAccess(access, toProjectId, toEnvironmentId);
    }
}

type ReferenceTargetAccess = Pick<ReferenceTarget, "id" | "projectId" | "environmentId" | "type">;

const readResources: ScopeMeta = { domain: "resources", action: "read" };

const readSecrets: ScopeMeta = { domain: "resources", action: "secrets" };

const readCredentials: ScopeMeta = { domain: "buckets", action: "credentials" };

/** Whether the caller can read everything a reference may point at, so none needs checking. */
export function canReadEveryReference({ grants }: Access): boolean {
    return [readSecrets, readCredentials].every((meta) =>
        hasScope(grants, { ...meta, orgWideOnly: true }),
    );
}

/** Whether the caller may resolve values (including secrets) from a referenced resource. */
export function canReadReferenceTarget(
    access: Access,
    target: ReferenceTargetAccess,
    ownResourceId?: string,
): boolean {
    if (ownResourceId && target.id === ownResourceId) return true;

    return hasScopeIn(access, target.type === "bucket" ? readCredentials : readSecrets, target);
}

/** Whether the caller may list autocomplete keys for a reference target (keys only, no values). */
export function canListReferenceTarget(access: Access, target: ReferenceTargetAccess): boolean {
    return hasScopeIn(
        access,
        target.type === "bucket" ? { domain: "buckets", action: "read" } : readResources,
        target,
    );
}

/** Rejects when any direct or transitive reference target is outside the caller's grants. */
export function assertReferenceTargetsAccessible(
    access: Access,
    targets: readonly ReferenceTargetAccess[],
    ownResourceId?: string,
): void {
    for (const target of targets) {
        if (!canReadReferenceTarget(access, target, ownResourceId))
            throw new ORPCError("FORBIDDEN", {
                message: "You don't have access to a referenced resource.",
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
 * Ensures the caller cannot introduce a new `{{ resourceId.KEY }}` reference pointing at a
 * resource or bucket it cannot read (directly or transitively). Pre-existing unchanged variable
 * references set up by an owner stay allowed so routine edits to other variables don't break.
 */
export async function assertWrittenReferencesAllowed(
    db: Pick<Database, "select" | "execute">,
    access: Access,
    projectId: string,
    nextEnvText: string,
    previousEnvText = "",
    ownResourceId?: string,
): Promise<void> {
    if (canReadEveryReference(access)) return;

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

    const [project] = await db
        .select({ clusterId: projects.clusterId })
        .from(projects)
        .where(eq(projects.id, projectId));

    if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

    const targets = await referenceTargets(db, project.clusterId, [...newIds]);
    assertReferenceTargetsAccessible(access, targets, ownResourceId);
}
