import type { AuditAction } from "@clowder/db/audit-actions";
import {
    auditLogs,
    deployments,
    resources,
    user,
    type DeploymentStatus,
} from "@clowder/db/schema/index";
import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import * as v from "valibot";

import { organizationProcedure } from "../..";
import { assertWholeProjectAccess, scope } from "../../scopes";
import { assertProjectVisible } from "../resources/access";

const PAGE_SIZE = 30;

const kinds = ["deployment", "created", "removed", "changed"] as const;

export type ActivityKind = (typeof kinds)[number];

/**
 * The audited actions a project's members see. Left out: `resource.deploy`, which its deployment
 * shows with how it ended, and terminals and revealed credentials, which only owners see.
 */
const actionKinds: Partial<Record<AuditAction, Exclude<ActivityKind, "deployment">>> = {
    "bucket.create": "created",
    "environment.create": "created",
    "group.create": "created",
    "project.create": "created",
    "resource.create": "created",
    "sandbox.create": "created",
    "bucket.delete": "removed",
    "environment.delete": "removed",
    "group.delete": "removed",
    "resource.delete": "removed",
    "sandbox.destroy": "removed",
    "volume.delete": "removed",
    "bucket.set_quota": "changed",
    "environment.rename": "changed",
    "environment.set_previews": "changed",
    "environment.sync": "changed",
    "group.copy": "changed",
    "group.move": "changed",
    "group.update": "changed",
    "project.update": "changed",
    "resource.add_config": "changed",
    "resource.add_metrics": "changed",
    "resource.add_pooler": "changed",
    "resource.add_volume": "changed",
    "resource.attach_config": "changed",
    "resource.attach_volume": "changed",
    "resource.copy": "changed",
    "resource.delete_config": "changed",
    "resource.delete_volume": "changed",
    "resource.detach_config": "changed",
    "resource.detach_git": "changed",
    "resource.detach_volume": "changed",
    "resource.discard_changes": "changed",
    "resource.enable_query_statistics": "changed",
    "resource.expose": "changed",
    "resource.move": "changed",
    "resource.move_service": "changed",
    "resource.pull_git": "changed",
    "resource.push_git": "changed",
    "resource.regenerate_password": "changed",
    "resource.rename_postgres_role": "changed",
    "resource.rollback": "changed",
    "resource.set_builder": "changed",
    "resource.set_git_source": "changed",
    "resource.set_git_watch": "changed",
    "resource.set_group": "changed",
    "resource.set_running": "changed",
    "resource.update": "changed",
    "resource.update_config": "changed",
    "resource.update_image": "changed",
    "resource.update_settings": "changed",
    "resource.update_spec": "changed",
    "resource.update_variables": "changed",
    "resource.update_volume": "changed",
    "sandbox.set_limits": "changed",
    "sandbox.set_running": "changed",
};

// SAFETY: Object.keys returns exactly the keys of this literal.
const shownActions = Object.keys(actionKinds) as AuditAction[];

const uuid = v.pipe(v.string(), v.uuid());

const cursor = v.object({ at: v.pipe(v.string(), v.isoTimestamp()), id: v.string() });

/** Both sources sort by time, then id. Collation "C" orders ids like JavaScript's `<`. */
function position(at: SQL<Date>, id: SQL, after: v.InferOutput<typeof cursor> | undefined) {
    const key = sql`${id}::text collate "C"`;

    return {
        before: after && sql`(${at}, ${key}) < (${after.at}::timestamptz, ${after.id})`,
        order: [desc(at), desc(key)] as const,
    };
}

export const activityRouter = {
    /** What happened in a project, newest first: its deployments and the changes members made. */
    listActivity: organizationProcedure
        .meta(scope("projects", "read"))
        .input(
            v.object({
                projectId: uuid,
                resourceId: v.optional(uuid),
                kind: v.optional(v.picklist(kinds)),
                cursor: v.optional(cursor),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            await assertProjectVisible(db, organizationId, input.projectId);
            assertWholeProjectAccess(access, input.projectId);

            const { kind, resourceId } = input;

            const changedAt = position(
                sql<Date>`${auditLogs.createdAt}`,
                sql`${auditLogs.id}`,
                input.cursor,
            );

            // A deployment moves up when it settles, which is when it's news. Cut to the milliseconds
            // a cursor keeps, or a page could skip one that settled within the same millisecond.
            const settledAt = sql<Date>`date_trunc('milliseconds', coalesce(${deployments.finishedAt}, ${deployments.createdAt}))`;
            const deployedAt = position(settledAt, sql`${deployments.id}`, input.cursor);

            const actions = shownActions.filter(
                (action) => kind === undefined || actionKinds[action] === kind,
            );

            // One more than a page from each tells whether there is a next one.
            const [changes, deployed] = await Promise.all([
                actions.length
                    ? db
                          .select()
                          .from(auditLogs)
                          .where(
                              and(
                                  // A move or copy belongs to the project it arrives in too.
                                  or(
                                      eq(auditLogs.projectId, input.projectId),
                                      sql`lower(${auditLogs.details}->>'toProjectId') = lower(${input.projectId})`,
                                  ),
                                  // Others can fail at guessing this project's id.
                                  eq(auditLogs.organizationId, organizationId),
                                  eq(auditLogs.outcome, "success"),
                                  inArray(auditLogs.action, actions),
                                  resourceId ? eq(auditLogs.targetId, resourceId) : undefined,
                                  changedAt.before,
                              ),
                          )
                          .orderBy(...changedAt.order)
                          .limit(PAGE_SIZE + 1)
                    : [],
                kind === undefined || kind === "deployment"
                    ? db
                          .select({
                              id: deployments.id,
                              status: deployments.status,
                              createdAt: deployments.createdAt,
                              finishedAt: deployments.finishedAt,
                              resourceId: resources.id,
                              resourceName: resources.name,
                          })
                          .from(deployments)
                          .innerJoin(resources, eq(resources.id, deployments.resourceId))
                          .where(
                              and(
                                  eq(resources.projectId, input.projectId),
                                  // Destroying a sandbox shows as its removal.
                                  inArray(deployments.name, ["DeployResource", "ProvisionSandbox"]),
                                  resourceId ? eq(resources.id, resourceId) : undefined,
                                  deployedAt.before,
                              ),
                          )
                          .orderBy(...deployedAt.order)
                          .limit(PAGE_SIZE + 1)
                    : [],
            ]);

            const targetIds = changes.flatMap(({ targetId }) =>
                targetId && v.is(uuid, targetId) ? [targetId] : [],
            );

            const actorIds = changes.flatMap(({ actorType, actorId }) =>
                actorType === "user" ? [actorId] : [],
            );

            const [existing, actors] = await Promise.all([
                db
                    .select({ id: resources.id, name: resources.name, type: resources.type })
                    .from(resources)
                    .where(
                        and(
                            eq(resources.projectId, input.projectId),
                            inArray(resources.id, [
                                ...targetIds,
                                ...deployed.map((deployment) => deployment.resourceId),
                            ]),
                        ),
                    ),
                db
                    .select({ id: user.id, name: user.name, image: user.image })
                    .from(user)
                    .where(inArray(user.id, actorIds)),
            ]);

            const resourcesById = new Map(existing.map((resource) => [resource.id, resource]));
            const actorsById = new Map(actors.map((actor) => [actor.id, actor]));

            const events = [
                ...changes.map((entry) => {
                    const resource = resourcesById.get(entry.targetId ?? "");

                    return {
                        id: String(entry.id),
                        at: entry.createdAt,
                        kind: actionKinds[entry.action]!,
                        action: entry.action,
                        status: null,
                        target: {
                            id: entry.targetId,
                            name: resource?.name ?? entry.targetName,
                            type: resource?.type ?? entry.targetType,
                            /** Whether it is a resource still in this project, so it has a card to open. */
                            open: resource !== undefined,
                        },
                        actor: {
                            id: entry.actorId,
                            type: entry.actorType,
                            // Only owners manage keys, so members don't see their names.
                            name:
                                entry.actorType === "api_key"
                                    ? null
                                    : (actorsById.get(entry.actorId)?.name ?? entry.actorName),
                            image: actorsById.get(entry.actorId)?.image ?? null,
                        },
                    };
                }),
                ...deployed.map((deployment) => ({
                    id: deployment.id,
                    at: deployment.finishedAt ?? deployment.createdAt,
                    kind: "deployment" as const,
                    action: null,
                    // SAFETY: the worker and the API only ever write these statuses.
                    status: deployment.status as DeploymentStatus,
                    target: {
                        id: deployment.resourceId,
                        name: deployment.resourceName,
                        type: resourcesById.get(deployment.resourceId)?.type ?? "compose",
                        open: true,
                    },
                    actor: null,
                })),
            ].sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : -1));

            const page = events.slice(0, PAGE_SIZE);
            const last = page.at(-1);

            return {
                events: page,
                nextCursor:
                    last && events.length > PAGE_SIZE
                        ? { at: last.at.toISOString(), id: last.id }
                        : null,
            };
        }),
};
