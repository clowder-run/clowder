import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { deleteEmptyGroups } from "@clowder/db/groups";
import { resourceGroups, resources } from "@clowder/db/schema/index";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import { assertEnvironmentAccess, scope } from "../../scopes";
import { assertProjectVisible, editableProject } from "./access";
import { environmentIdInput } from "../../environments";

const uuid = v.pipe(v.string(), v.uuid());

const groupDetails = {
    name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
    icon: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(1_000_000))),
};

// Railway's groups: canvas frames around whole resources. Each resource keeps its own
// Compose file and deploys on its own; a group only draws them together.
export const resourceGroupsRouter = {
    listGroups: organizationProcedure
        .meta(scope("resources", "read"))
        .input(v.object({ projectId: uuid, environmentId: environmentIdInput }))
        .handler(async ({ context: { apiKey, db, organizationId }, input }) => {
            await assertProjectVisible(db, organizationId, input.projectId);
            const environmentId = input.environmentId ?? input.projectId;
            assertEnvironmentAccess(apiKey, input.projectId, environmentId);

            return db
                .select({
                    id: resourceGroups.id,
                    projectId: resourceGroups.projectId,
                    name: resourceGroups.name,
                    icon: resourceGroups.icon,
                })
                .from(resourceGroups)
                .where(
                    and(
                        eq(resourceGroups.projectId, input.projectId),
                        eq(resourceGroups.environmentId, environmentId),
                    ),
                )
                .orderBy(asc(resourceGroups.createdAt));
        }),

    // Railway's "Group › New Group": a group always starts with the resources put in it.
    createGroup: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("group.create", "group"))
        .input(
            v.object({
                projectId: uuid,
                ...groupDetails,
                resourceIds: v.pipe(v.array(uuid), v.minLength(1)),
            }),
        )
        .handler(async ({ context: { apiKey, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const [project] = await editableProject(tx, organizationId, input.projectId);

                if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

                const ids = [...new Set(input.resourceIds)];

                // A group frames resources of one environment, the one they are in.
                const members = await tx
                    .selectDistinct({ environmentId: resources.environmentId })
                    .from(resources)
                    .where(and(inArray(resources.id, ids), eq(resources.projectId, project.id)));

                if (members.length > 1)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "A group's resources must all be in one environment.",
                    });

                if (!members[0])
                    throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                assertEnvironmentAccess(apiKey, project.id, members[0].environmentId);

                const [group] = await tx
                    .insert(resourceGroups)
                    .values({
                        id: randomUUID(),
                        projectId: project.id,
                        environmentId: members[0].environmentId,
                        name: input.name,
                        icon: input.icon || null,
                    })
                    .returning();

                const moved = await tx
                    .update(resources)
                    .set({ groupId: group!.id })
                    .where(and(inArray(resources.id, ids), eq(resources.projectId, project.id)))
                    .returning({ id: resources.id });

                if (moved.length !== ids.length)
                    throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                await deleteEmptyGroups(tx, [project.id]);

                return group!;
            }),
        ),

    // Like `updateDetails`, it replaces both fields, so the caller sends the one it keeps.
    updateGroup: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("group.update", "group", ["name"]))
        .input(v.object({ projectId: uuid, groupId: uuid, ...groupDetails }))
        .handler(async ({ context: { apiKey, db, organizationId }, input }) => {
            const [existing] = await db
                .select({ environmentId: resourceGroups.environmentId })
                .from(resourceGroups)
                .where(
                    and(
                        eq(resourceGroups.id, input.groupId),
                        eq(resourceGroups.projectId, input.projectId),
                        sql`${resourceGroups.projectId} in (${editableProject(db, organizationId, input.projectId)})`,
                    ),
                )
                .limit(1);

            if (!existing) throw new ORPCError("NOT_FOUND", { message: "Group not found." });

            assertEnvironmentAccess(apiKey, input.projectId, existing.environmentId);

            const [group] = await db
                .update(resourceGroups)
                .set({ name: input.name, icon: input.icon || null })
                .where(
                    and(
                        eq(resourceGroups.id, input.groupId),
                        eq(resourceGroups.projectId, input.projectId),
                    ),
                )
                .returning();

            if (!group) throw new ORPCError("NOT_FOUND", { message: "Group not found." });

            return group;
        }),

    // Railway's "Remove Group": the frame goes, its resources stay where they are.
    deleteGroup: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("group.delete", "group"))
        .input(v.object({ projectId: uuid, groupId: uuid }))
        .handler(async ({ context: { apiKey, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                // Its resources before the group, which the delete unsets them from.
                await tx
                    .select({ id: resources.id })
                    .from(resources)
                    .where(
                        and(
                            eq(resources.groupId, input.groupId),
                            eq(resources.projectId, input.projectId),
                        ),
                    )
                    .for("update");

                const [existing] = await tx
                    .select({ environmentId: resourceGroups.environmentId })
                    .from(resourceGroups)
                    .where(
                        and(
                            eq(resourceGroups.id, input.groupId),
                            eq(resourceGroups.projectId, input.projectId),
                            sql`${resourceGroups.projectId} in (${editableProject(tx, organizationId, input.projectId)})`,
                        ),
                    )
                    .for("update");

                if (!existing) throw new ORPCError("NOT_FOUND", { message: "Group not found." });

                assertEnvironmentAccess(apiKey, input.projectId, existing.environmentId);

                await tx.delete(resourceGroups).where(eq(resourceGroups.id, input.groupId));
            }),
        ),

    // Into another group of the same environment, or out of any (null).
    setGroup: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.set_group", "resource", ["groupId"]))
        .input(v.object({ projectId: uuid, resourceId: uuid, groupId: v.nullable(uuid) }))
        .handler(async ({ context: { apiKey, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const notFound = new ORPCError("NOT_FOUND", {
                    message: "Resource or group not found.",
                });

                // The resource before its group, the order group transfers lock in too.
                const [resource] = await tx
                    .select({ id: resources.id, environmentId: resources.environmentId })
                    .from(resources)
                    .where(
                        and(
                            eq(resources.id, input.resourceId),
                            eq(resources.projectId, input.projectId),
                            sql`${resources.projectId} in (${editableProject(tx, organizationId, input.projectId)})`,
                        ),
                    )
                    .for("update");

                if (!resource) throw notFound;

                assertEnvironmentAccess(apiKey, input.projectId, resource.environmentId);

                if (input.groupId !== null) {
                    // Checked under the lock, so a group moving to another project is never joined.
                    const [group] = await tx
                        .select({ id: resourceGroups.id })
                        .from(resourceGroups)
                        .where(
                            and(
                                eq(resourceGroups.id, input.groupId),
                                eq(resourceGroups.projectId, input.projectId),
                                eq(resourceGroups.environmentId, resource.environmentId),
                            ),
                        )
                        .for("key share");

                    if (!group) throw notFound;
                }

                const [updated] = await tx
                    .update(resources)
                    .set({ groupId: input.groupId })
                    .where(eq(resources.id, resource.id))
                    .returning({ id: resources.id, groupId: resources.groupId });

                await deleteEmptyGroups(tx, [input.projectId]);

                return updated!;
            }),
        ),
};
