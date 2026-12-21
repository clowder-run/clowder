import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import type { Database } from "@clowder/db";
import {
    auditText,
    finishAudit,
    startAudit,
    type AuditEntry,
    type AuditTarget,
} from "@clowder/db/audit";
import type { AuditAction, AuditTargetType } from "@clowder/db/audit-actions";
import { getOrganizationMembership } from "@clowder/db/organizations";
import { invitation, member, organization, user } from "@clowder/db/schema/auth";
import { and, eq, or } from "drizzle-orm";
import { z } from "zod";

import { CLIENT_IP_HEADER } from "./client-ip";

// The organization endpoints that change something. Better Auth serves them itself, so the audit
// log of `organizationProcedure` never sees them.
const actions = {
    "/organization/create": ["organization.create", "organization"],
    "/organization/update": ["organization.update", "organization"],
    "/organization/delete": ["organization.delete", "organization"],
    "/organization/invite-member": ["invitation.create", "invitation"],
    "/organization/accept-invitation": ["invitation.accept", "invitation"],
    "/organization/reject-invitation": ["invitation.reject", "invitation"],
    "/organization/cancel-invitation": ["invitation.cancel", "invitation"],
    "/organization/remove-member": ["member.remove", "member"],
    "/organization/update-member-role": ["member.update_role", "member"],
    "/organization/leave": ["member.leave", "member"],
} satisfies Record<string, [AuditAction, AuditTargetType]>;

const auditedPath = z.enum(
    // SAFETY: Object.keys returns exactly the keys of this literal.
    Object.keys(actions) as [keyof typeof actions, ...(keyof typeof actions)[]],
);

// Hooks run before Better Auth validates the body.
const text = z.string().transform(auditText).optional().catch(undefined);

const bodySchema = z
    .object({
        organizationId: text,
        name: text,
        email: text,
        keyId: text,
        invitationId: text,
        memberId: text,
        memberIdOrEmail: text,
        role: z
            .union([z.string(), z.array(z.string()).transform((roles) => roles.join(","))])
            .transform(auditText)
            .optional()
            .catch(undefined),
    })
    .catch({});

type Body = z.infer<typeof bodySchema>;

type Session = NonNullable<Awaited<ReturnType<typeof getSessionFromCtx>>>;

type Subject = { organizationId: string; target: AuditTarget };

/** What a call is about, or undefined when that isn't there or isn't this user's to act on. */
async function findSubject(
    database: Database,
    path: keyof typeof actions,
    body: Body,
    session: Session,
): Promise<Subject | undefined> {
    const type = actions[path][1];

    // Each endpoint reads only its own fields and ignores the rest, so this must too: otherwise an
    // extra `invitationId` or `keyId` would point the entry elsewhere, or at nothing.
    if (type === "invitation" && path !== "/organization/invite-member") {
        const [row] = await database
            .select()
            .from(invitation)
            .where(eq(invitation.id, body.invitationId ?? ""))
            .limit(1);

        if (!row) return undefined;

        const invited = row.email.toLowerCase() === session.user.email.toLowerCase();

        return invited ||
            (await getOrganizationMembership(database, session.user.id, row.organizationId))
            ? { organizationId: row.organizationId, target: { id: row.id, name: row.email } }
            : undefined;
    }

    // `||` like Better Auth, which falls back to the active organization on an empty id too.
    const organizationId =
        body.organizationId || z.string().safeParse(session.session.activeOrganizationId).data;

    // Nobody writes to the log of an organization they aren't in.
    if (
        !organizationId ||
        !(await getOrganizationMembership(database, session.user.id, organizationId))
    )
        return undefined;

    switch (type) {
        case "organization": {
            const [row] = await database
                .select({ id: organization.id, name: organization.name })
                .from(organization)
                .where(eq(organization.id, organizationId));

            return { organizationId, target: row ?? {} };
        }

        case "member": {
            const subject =
                path === "/organization/remove-member" ? body.memberIdOrEmail : body.memberId;

            const [row] = await database
                .select({ id: member.id, name: user.email })
                .from(member)
                .innerJoin(user, eq(user.id, member.userId))
                .where(
                    and(
                        eq(member.organizationId, organizationId),
                        path === "/organization/leave"
                            ? eq(member.userId, session.user.id)
                            : or(eq(member.id, subject ?? ""), eq(user.email, subject ?? "")),
                    ),
                )
                .limit(1);

            return { organizationId, target: row ?? { name: subject } };
        }

        case "invitation":
            return { organizationId, target: { name: body.email } };
        default:
            return { organizationId, target: { name: body.name } };
    }
}

function entryFor(
    path: keyof typeof actions,
    session: Session,
    organizationId: string,
    headers: Headers | undefined,
    role?: string,
): AuditEntry {
    const [action, targetType] = actions[path];

    return {
        organizationId,
        actorType: "user",
        actorId: session.user.id,
        actorName: session.user.name,
        actorEmail: session.user.email,
        ipAddress: headers?.get(CLIENT_IP_HEADER),
        action,
        targetType,
        details: role ? { role } : null,
    };
}

const idSchema = z.object({ id: z.string() });

/**
 * Records organization, member and API key changes in the audit log. Like `organizationProcedure`,
 * the entry is written before the endpoint runs, and its outcome after.
 */
export type AuditPlugin = {
    id: string;
    hooks: BetterAuthPlugin["hooks"];
};

export function auditPlugin(database: Database): AuditPlugin {
    return {
        id: "clowder-audit",
        hooks: {
            before: [
                {
                    matcher: (ctx) => auditedPath.safeParse(ctx.path).success,
                    handler: createAuthMiddleware(async (ctx) => {
                        const path = auditedPath.parse(ctx.path);

                        // There is no organization to record it under until it exists.
                        if (path === "/organization/create") return;

                        const session = await getSessionFromCtx(ctx);

                        if (!session) return;

                        const body = bodySchema.parse(ctx.body);
                        const subject = await findSubject(database, path, body, session);

                        if (!subject) return;

                        const auditIds = await startAudit(
                            database,
                            entryFor(path, session, subject.organizationId, ctx.headers, body.role),
                            [subject.target],
                        );

                        return { context: { auditIds } };
                    }),
                },
            ],
            after: [
                {
                    matcher: (ctx) => auditedPath.safeParse(ctx.path).success,
                    handler: createAuthMiddleware(async (ctx) => {
                        const { returned } = ctx.context;
                        const created = idSchema.safeParse(returned).data;

                        if (ctx.path === "/organization/create") {
                            const session = await getSessionFromCtx(ctx);

                            if (!session || !created || isAPIError(returned)) return;

                            await startAudit(
                                database,
                                entryFor(ctx.path, session, created.id, ctx.headers),
                                [{ id: created.id, name: bodySchema.parse(ctx.body).name }],
                                "success",
                            );

                            return;
                        }

                        // Set by the hook above.
                        const { data } = z.object({ auditIds: z.array(z.number()) }).safeParse(ctx);

                        if (!data) return;

                        if (isAPIError(returned))
                            await finishAudit(database, data.auditIds, String(returned.status));
                        else
                            await finishAudit(
                                database,
                                data.auditIds,
                                null,
                                ctx.path === "/organization/invite-member" ? created : undefined,
                            );
                    }),
                },
            ],
        },
    } satisfies BetterAuthPlugin;
}
