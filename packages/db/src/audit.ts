import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { AuditAction, AuditTargetType } from "./audit-actions";
import type { Database } from "./index";
import {
    apikey,
    auditLogs,
    clusters,
    deployments,
    environments,
    gitConnections,
    invitation,
    member,
    notificationChannels,
    oidcProviders,
    organization,
    projects,
    resourceGroups,
    registryLogins,
    resources,
    s3Connections,
    sandboxImages,
    user,
} from "./schema";

export type AuditEntry = Pick<
    typeof auditLogs.$inferInsert,
    | "organizationId"
    | "actorType"
    | "actorId"
    | "actorName"
    | "actorEmail"
    | "ipAddress"
    | "action"
    | "targetType"
    | "details"
    | "projectId"
>;

export type AuditTarget = { id?: string | null; name?: string | null };

const RETENTION_DAYS = 365;

/**
 * Cuts a string from an unvalidated input to what Postgres takes: bounded, without NUL bytes or
 * half a surrogate pair. Otherwise a bad input would fail as a lost audit entry.
 */
export function auditText(value: string) {
    return value.slice(0, 200).toWellFormed().replaceAll("\0", "");
}

/**
 * Writes one entry per target. Call it before an action and `finishAudit` after, so an action
 * whose entry can't be written never runs. Pass `success` only inside the action's own transaction.
 */
export async function startAudit(
    db: Pick<Database, "insert">,
    entry: AuditEntry,
    targets: AuditTarget[],
    outcome: "started" | "success" = "started",
) {
    const rows = await db
        .insert(auditLogs)
        .values(
            targets.map(({ id, name }) => ({
                ...entry,
                targetId: id,
                targetName: name,
                outcome,
            })),
        )
        .returning({ id: auditLogs.id });

    return rows.map((row) => row.id);
}

/**
 * Records how an action ended. The action already happened, so a failed write is logged instead of
 * thrown, and the entry stays "started". `created` names a target that had no id before.
 */
export async function finishAudit(
    db: Database,
    ids: number[],
    errorCode: string | null,
    created?: AuditTarget & { projectId?: string | null },
) {
    try {
        await db
            .update(auditLogs)
            .set({
                outcome: errorCode === null ? "success" : "failure",
                errorCode,
                targetId: created?.id ?? undefined,
                targetName: created?.name ?? undefined,
                projectId: created?.projectId ?? undefined,
            })
            .where(inArray(auditLogs.id, ids));
    } catch (error) {
        console.error(`Recording the outcome of audit entries ${ids.join(", ")} failed:`, error);
    }
}

/**
 * The names of an action's targets, read before it runs because it may delete them. Only finds
 * targets of this organization, so another one's names never reach its log.
 */
export function auditTargetNames(
    db: Database,
    type: AuditTargetType,
    organizationId: string,
    ids: string[],
): PromiseLike<{ id: string; name: string | null }[]> {
    const owned = eq(clusters.organizationId, organizationId);

    switch (type) {
        case "cluster":
            return db
                .select({ id: clusters.id, name: clusters.name })
                .from(clusters)
                .where(and(inArray(clusters.id, ids), owned));
        case "project":
            return db
                .select({ id: projects.id, name: projects.name })
                .from(projects)
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .where(and(inArray(projects.id, ids), owned));
        case "environment":
            return db
                .select({ id: environments.id, name: environments.name })
                .from(environments)
                .innerJoin(projects, eq(projects.id, environments.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .where(and(inArray(environments.id, ids), owned));
        case "group":
            return db
                .select({ id: resourceGroups.id, name: resourceGroups.name })
                .from(resourceGroups)
                .innerJoin(projects, eq(projects.id, resourceGroups.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .where(and(inArray(resourceGroups.id, ids), owned));
        // A bucket's and a builder's id is its resource's.
        case "resource":
        case "bucket":
        case "builder":
            return db
                .select({ id: resources.id, name: resources.name })
                .from(resources)
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .where(and(inArray(resources.id, ids), owned));
        case "deployment":
            return db
                .select({
                    id: deployments.id,
                    name: sql<string>`coalesce(${resources.name}, ${clusters.name})`,
                })
                .from(deployments)
                .innerJoin(clusters, eq(clusters.id, deployments.clusterId))
                .leftJoin(resources, eq(resources.id, deployments.resourceId))
                .where(and(inArray(deployments.id, ids), owned));
        case "git_connection":
            return db
                .select({ id: gitConnections.id, name: gitConnections.name })
                .from(gitConnections)
                .where(
                    and(
                        inArray(gitConnections.id, ids),
                        eq(gitConnections.organizationId, organizationId),
                    ),
                );
        case "s3_connection":
            return db
                .select({ id: s3Connections.id, name: s3Connections.name })
                .from(s3Connections)
                .where(
                    and(
                        inArray(s3Connections.id, ids),
                        eq(s3Connections.organizationId, organizationId),
                    ),
                );
        case "notification_channel":
            return db
                .select({ id: notificationChannels.id, name: notificationChannels.name })
                .from(notificationChannels)
                .where(
                    and(
                        inArray(notificationChannels.id, ids),
                        eq(notificationChannels.organizationId, organizationId),
                    ),
                );
        case "registry_login":
            return db
                .select({ id: registryLogins.id, name: registryLogins.registry })
                .from(registryLogins)
                .where(
                    and(
                        inArray(registryLogins.id, ids),
                        eq(registryLogins.organizationId, organizationId),
                    ),
                );
        case "sandbox_image":
            return db
                .select({ id: sandboxImages.id, name: sandboxImages.image })
                .from(sandboxImages)
                .where(
                    and(
                        inArray(sandboxImages.id, ids),
                        eq(sandboxImages.organizationId, organizationId),
                    ),
                );
        case "oidc_provider":
            return db
                .select({ id: oidcProviders.id, name: oidcProviders.name })
                .from(oidcProviders)
                .where(
                    and(
                        inArray(oidcProviders.id, ids),
                        eq(oidcProviders.organizationId, organizationId),
                    ),
                );
        case "api_key":
            return db
                .select({ id: apikey.id, name: apikey.name })
                .from(apikey)
                .where(and(inArray(apikey.id, ids), eq(apikey.referenceId, organizationId)));
        case "invitation":
            return db
                .select({ id: invitation.id, name: invitation.email })
                .from(invitation)
                .where(
                    and(inArray(invitation.id, ids), eq(invitation.organizationId, organizationId)),
                );
        case "member":
            return db
                .select({ id: member.id, name: user.email })
                .from(member)
                .innerJoin(user, eq(user.id, member.userId))
                .where(and(inArray(member.id, ids), eq(member.organizationId, organizationId)));
        case "organization":
            return db
                .select({ id: organization.id, name: organization.name })
                .from(organization)
                .where(and(inArray(organization.id, ids), eq(organization.id, organizationId)));
        // Nothing to look up: only ever created, or outside any organization.
        case "git_oauth_provider":
        case "instance":
        case "user":
            return Promise.resolve([]);
    }
}

/** Newest first; `before` is the last id of the previous page. A null organization lists the install's own log. */
export function listAuditLogs(
    db: Database,
    organizationId: string | null,
    filter: { before?: number; actorId?: string; action?: AuditAction; limit: number },
) {
    return db
        .select()
        .from(auditLogs)
        .where(
            and(
                organizationId === null
                    ? isNull(auditLogs.organizationId)
                    : eq(auditLogs.organizationId, organizationId),
                filter.before === undefined ? undefined : lt(auditLogs.id, filter.before),
                filter.actorId === undefined ? undefined : eq(auditLogs.actorId, filter.actorId),
                filter.action === undefined ? undefined : eq(auditLogs.action, filter.action),
            ),
        )
        .orderBy(desc(auditLogs.id))
        .limit(filter.limit);
}

/** Everyone in the organization's log, under the name they last acted with. */
export function listAuditActors(db: Database, organizationId: string) {
    return db
        .selectDistinctOn([auditLogs.actorId], {
            id: auditLogs.actorId,
            type: auditLogs.actorType,
            name: auditLogs.actorName,
            email: auditLogs.actorEmail,
        })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, organizationId))
        .orderBy(auditLogs.actorId, desc(auditLogs.id));
}

export async function deleteExpiredAuditLogs(db: Database) {
    await db
        .delete(auditLogs)
        .where(lt(auditLogs.createdAt, sql`now() - make_interval(days => ${RETENTION_DAYS})`));
}
