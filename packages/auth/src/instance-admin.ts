import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import type { Database } from "@clowder/db";
import { auditText, finishAudit, startAudit } from "@clowder/db/audit";
import type { AuditAction } from "@clowder/db/audit-actions";
import { leaveAllOrganizations } from "@clowder/db/organizations";
import { session as sessions, user } from "@clowder/db/schema/auth";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { CLIENT_IP_HEADER } from "./client-ip";

// Better Auth's admin endpoints that change something.
const actions = {
    "/admin/create-user": "user.create",
    "/admin/update-user": "user.update",
    "/admin/set-role": "user.set_role",
    "/admin/set-user-password": "user.set_password",
    "/admin/ban-user": "user.ban",
    "/admin/unban-user": "user.unban",
    "/admin/revoke-user-session": "user.sign_out",
    "/admin/revoke-user-sessions": "user.sign_out",
    "/admin/impersonate-user": "user.impersonate",
    "/admin/remove-user": "user.delete",
} satisfies Record<string, AuditAction>;

const adminPath = z.enum(
    // SAFETY: Object.keys returns exactly the keys of this literal.
    Object.keys(actions) as [keyof typeof actions, ...(keyof typeof actions)[]],
);

const role = z
    .union([z.string(), z.array(z.string()).transform((roles) => roles.join(","))])
    .transform(auditText)
    .optional()
    .catch(undefined);

// Hooks run before Better Auth validates the body. It coerces the id, so this must too.
const bodySchema = z
    .object({
        // Never cleaned up: that could turn an id Better Auth finds nobody by into a real user's.
        userId: z.coerce
            .string()
            .refine((id) => auditText(id) === id)
            .optional()
            .catch(undefined),
        email: z.string().transform(auditText).optional().catch(undefined),
        role,
        sessionToken: z.string().optional().catch(undefined),
        data: z
            // Better Auth stores any `banned`, so whatever isn't a boolean counts as a ban.
            .object({ role, banned: z.boolean().optional().catch(true) })
            .optional()
            .catch(undefined),
    })
    .catch({});

/** Better Auth stores several roles comma-separated. */
export function isAdmin(roles: string | null | undefined) {
    return (roles ?? "").split(",").some((item) => item.trim() === "admin");
}

const hookContext = z.object({ adminAuditIds: z.array(z.number()) });

/** The role a call sets, read from the field its endpoint reads. */
function roleSetBy(path: keyof typeof actions, body: z.infer<typeof bodySchema>) {
    if (path === "/admin/update-user") return body.data?.role;

    return path === "/admin/create-user" ? (body.role ?? body.data?.role) : body.role;
}

/** Who a call is about. A new user has no id yet, and a single session is named by its token. */
async function findTarget(
    database: Database,
    path: keyof typeof actions,
    body: z.infer<typeof bodySchema>,
) {
    if (path === "/admin/create-user") return { name: body.email };

    if (path === "/admin/revoke-user-session") {
        const [owner] = await database
            .select({ id: user.id, name: user.email })
            .from(sessions)
            .innerJoin(user, eq(user.id, sessions.userId))
            .where(eq(sessions.token, body.sessionToken ?? ""));

        return owner ?? {};
    }

    const [target] = await database
        .select({ id: user.id, name: user.email })
        .from(user)
        .where(eq(user.id, body.userId ?? ""));

    return target ?? { id: body.userId };
}

/**
 * Runs before Better Auth deletes the account, because it can't share a transaction with it. If
 * that then fails, the user is left without organizations and can be deleted again.
 */
async function leaveOrganizations(database: Database, userId: string) {
    const blocked = await leaveAllOrganizations(database, userId);

    if (!blocked) return;

    throw new APIError("BAD_REQUEST", {
        message:
            blocked.reason === "members"
                ? `They are the only owner of ${blocked.name}. Make another member an owner first.`
                : `${blocked.name} belongs only to them and still has clusters or S3 connections. Delete those first.`,
    });
}

/**
 * Guards and records what instance admins do to accounts. Better Auth already refuses banning or
 * deleting yourself; refusing to demote yourself too means an install always keeps an admin.
 */
export type InstanceAdminPlugin = {
    id: string;
    hooks: BetterAuthPlugin["hooks"];
};

export function instanceAdminPlugin(database: Database): InstanceAdminPlugin {
    return {
        id: "clowder-instance-admin",
        hooks: {
            before: [
                {
                    matcher: (ctx) => adminPath.safeParse(ctx.path).success,
                    handler: createAuthMiddleware(async (ctx) => {
                        const path = adminPath.parse(ctx.path);
                        const session = await getSessionFromCtx(ctx);

                        // Better Auth refuses these itself.
                        if (!session || !isAdmin(session.user.role)) return;

                        const body = bodySchema.parse(ctx.body);
                        const newRole = roleSetBy(path, body);
                        const isSelf = body.userId === session.user.id;

                        // Exactly "admin": the admin area accepts no other spelling or list.
                        if (isSelf && newRole !== undefined && newRole !== "admin")
                            throw new APIError("BAD_REQUEST", {
                                message: "Ask another instance admin to remove your admin role.",
                            });

                        if (isSelf && path === "/admin/update-user" && body.data?.banned)
                            throw new APIError("BAD_REQUEST", {
                                message: "You cannot ban yourself.",
                            });

                        const adminAuditIds = await startAudit(
                            database,
                            {
                                organizationId: null,
                                actorType: "user",
                                actorId: session.user.id,
                                actorName: session.user.name,
                                actorEmail: session.user.email,
                                ipAddress: ctx.headers?.get(CLIENT_IP_HEADER),
                                action: actions[path],
                                targetType: "user",
                                details: newRole ? { role: newRole } : null,
                            },
                            [await findTarget(database, path, body)],
                        );

                        if (path === "/admin/remove-user" && !isSelf)
                            try {
                                await leaveOrganizations(database, body.userId ?? "");
                            } catch (error) {
                                await finishAudit(
                                    database,
                                    adminAuditIds,
                                    isAPIError(error)
                                        ? String(error.status)
                                        : "INTERNAL_SERVER_ERROR",
                                );

                                throw error;
                            }

                        return { context: { adminAuditIds } };
                    }),
                },
            ],
            after: [
                {
                    matcher: (ctx) => adminPath.safeParse(ctx.path).success,
                    handler: createAuthMiddleware(async (ctx) => {
                        // Set by the hook above.
                        const { data } = hookContext.safeParse(ctx);

                        if (!data) return;

                        const { returned } = ctx.context;

                        await finishAudit(
                            database,
                            data.adminAuditIds,
                            isAPIError(returned) ? String(returned.status) : null,
                        );
                    }),
                },
            ],
        },
    } satisfies BetterAuthPlugin;
}
