import { ORPCError } from "@orpc/server";
import { listAuditActors, listAuditLogs } from "@clowder/db/audit";
import { auditActions, type AuditAction } from "@clowder/db/audit-actions";
import { getOrganizationMembership } from "@clowder/db/organizations";
import { isOwner } from "@clowder/db/roles";
import * as v from "valibot";

import { organizationProcedure, requireAuth } from "..";
import { unscoped } from "../scopes";

const PAGE_SIZE = 50;

// Owners only, like API keys. A key can't read it, so a leaked one can't watch who is looking.
const ownerProcedure = organizationProcedure
    .meta(unscoped())
    .use(requireAuth)
    .use(async ({ context: { db, organizationId, session }, next }) => {
        const membership = await getOrganizationMembership(db, session.user.id, organizationId);

        if (!membership || !isOwner(membership.role))
            throw new ORPCError("FORBIDDEN", { message: "Only owners can see the audit log." });

        return next();
    });

const action = v.picklist(
    // SAFETY: Object.keys returns exactly the keys of this literal.
    Object.keys(auditActions) as AuditAction[],
);

export const auditRouter = {
    list: ownerProcedure
        .input(
            v.object({
                cursor: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
                actorId: v.optional(v.pipe(v.string(), v.maxLength(256))),
                action: v.optional(action),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            // One more than a page tells whether there is a next one.
            const rows = await listAuditLogs(db, organizationId, {
                before: input.cursor,
                actorId: input.actorId,
                action: input.action,
                limit: PAGE_SIZE + 1,
            });

            const entries = rows.slice(0, PAGE_SIZE);

            return {
                entries,
                nextCursor: rows.length > PAGE_SIZE ? entries.at(-1)!.id : null,
            };
        }),
    actors: ownerProcedure.handler(({ context: { db, organizationId } }) =>
        listAuditActors(db, organizationId),
    ),
};
