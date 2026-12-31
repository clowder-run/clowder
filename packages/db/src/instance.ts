import { newestDeploymentFirst } from "./deployments";
import {
    and,
    count,
    countDistinct,
    desc,
    eq,
    gt,
    gte,
    ilike,
    inArray,
    isNotNull,
    isNull,
    lt,
    max,
    ne,
    notExists,
    or,
    sql,
    type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "./index";
import { isOwner } from "./roles";
import {
    auditLogs,
    clusters,
    deployments,
    member,
    organization,
    projects,
    resources,
    session,
    user,
    type ClusterHealthProblem,
} from "./schema";

// What instance admins see: everything on the install, across organizations. Names and statuses
// only, because an instance admin isn't a member of every organization.

type Page = { q?: string; limit: number; offset: number };

const contains = (q: string) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

export async function countInstance(db: Database) {
    const [users, organizations, clusterCount, resourceCount] = await Promise.all([
        db.$count(user),
        db.$count(organization),
        db.$count(clusters),
        db.$count(resources),
    ]);

    return { users, organizations, clusters: clusterCount, resources: resourceCount };
}

/** What happened on each of the last `days` days, today included. Days are in UTC. */
export async function instanceActivity(db: Database, days: number) {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - days + 1);

    const dayOf = (column: typeof deployments.createdAt | typeof auditLogs.createdAt) =>
        sql<string>`(${column} at time zone 'UTC')::date::text`;

    const deploymentDay = dayOf(deployments.createdAt);
    const auditDay = dayOf(auditLogs.createdAt);
    // Better Auth's timestamps have no time zone and are already in UTC.
    const signupDay = sql<string>`${user.createdAt}::date::text`;

    const ready = sql<number>`count(*) filter (where ${deployments.status} = 'ready')`.mapWith(
        Number,
    );

    const failed = sql<number>`count(*) filter (where ${deployments.status} = 'failed')`.mapWith(
        Number,
    );

    const settled = and(
        inArray(deployments.status, ["ready", "failed"]),
        gte(deployments.createdAt, since),
    );

    const [deployed, signups, people, busiest, [duration]] = await Promise.all([
        db
            .select({ day: deploymentDay, ready, failed })
            .from(deployments)
            .where(settled)
            .groupBy(deploymentDay),
        db
            .select({ day: signupDay, count: count() })
            .from(user)
            .where(gte(user.createdAt, since))
            .groupBy(signupDay),
        db
            // Includes accounts deleted since: they were active that day, and history must not change.
            .select({ day: auditDay, count: countDistinct(auditLogs.actorId) })
            .from(auditLogs)
            .where(and(eq(auditLogs.actorType, "user"), gte(auditLogs.createdAt, since)))
            .groupBy(auditDay),
        db
            .select({ id: organization.id, name: organization.name, deployments: count(), failed })
            .from(deployments)
            .innerJoin(clusters, eq(clusters.id, deployments.clusterId))
            .innerJoin(organization, eq(organization.id, clusters.organizationId))
            .where(settled)
            .groupBy(organization.id)
            .orderBy(desc(count()), organization.name)
            .limit(5),
        db
            .select({
                median: sql<
                    number | null
                >`percentile_cont(0.5) within group (order by extract(epoch from ${deployments.finishedAt} - ${deployments.createdAt}) * 1000)`,
            })
            .from(deployments)
            .where(
                and(
                    eq(deployments.name, "DeployResource"),
                    eq(deployments.status, "ready"),
                    gte(deployments.createdAt, since),
                ),
            ),
    ]);

    const deployedOn = new Map(deployed.map((row) => [row.day, row]));
    const signupsOn = new Map(signups.map((row) => [row.day, row.count]));
    const peopleOn = new Map(people.map((row) => [row.day, row.count]));

    return {
        daily: Array.from({ length: days }, (_, index) => {
            const day = new Date(since.getTime() + index * 86_400_000).toISOString().slice(0, 10);

            return {
                day,
                ready: deployedOn.get(day)?.ready ?? 0,
                failed: deployedOn.get(day)?.failed ?? 0,
                signups: signupsOn.get(day) ?? 0,
                activePeople: peopleOn.get(day) ?? 0,
            };
        }),
        busiest,
        medianDeployMs: duration?.median ?? null,
    };
}

/** Clusters whose last check found a problem. */
export function listTroubledClusters(db: Database, limit: number) {
    return db
        .select({
            id: clusters.id,
            name: clusters.name,
            problem: sql<ClusterHealthProblem>`${clusters.health}->>'problem'`,
            at: sql<string>`${clusters.health}->>'at'`,
            organizationId: organization.id,
            organizationName: organization.name,
        })
        .from(clusters)
        .innerJoin(organization, eq(organization.id, clusters.organizationId))
        .where(sql`${clusters.health}->>'problem' is not null`)
        .orderBy(clusters.createdAt)
        .limit(limit);
}

/** Deployments that failed, or never left the queue, and that nothing newer has replaced. */
export function listTroubledDeployments(db: Database, limit: number) {
    const newer = alias(deployments, "newer");

    const newerWith = (sameResource: SQL | undefined) =>
        db
            .select({ id: newer.id })
            .from(newer)
            .where(
                and(
                    sameResource,
                    eq(newer.clusterId, deployments.clusterId),
                    eq(newer.name, deployments.name),
                    gt(newer.createdAt, deployments.createdAt),
                ),
            );

    return db
        .select({
            id: deployments.id,
            name: deployments.name,
            status: deployments.status,
            createdAt: deployments.createdAt,
            resourceName: resources.name,
            clusterName: clusters.name,
            organizationId: organization.id,
            organizationName: organization.name,
        })
        .from(deployments)
        .innerJoin(clusters, eq(clusters.id, deployments.clusterId))
        .innerJoin(organization, eq(organization.id, clusters.organizationId))
        .leftJoin(resources, eq(resources.id, deployments.resourceId))
        .where(
            and(
                or(
                    eq(deployments.status, "failed"),
                    and(
                        eq(deployments.status, "queued"),
                        lt(deployments.createdAt, sql`now() - interval '10 minutes'`),
                    ),
                ),
                // A server that was given up on is no longer waiting for anyone.
                or(ne(deployments.name, "AddMachine"), isNotNull(clusters.pendingMachine)),
                // Two checks, because an index serves "=" and "is null" but not "is not distinct from".
                notExists(newerWith(eq(newer.resourceId, deployments.resourceId))),
                notExists(newerWith(and(isNull(deployments.resourceId), isNull(newer.resourceId)))),
            ),
        )
        .orderBy(newestDeploymentFirst)
        .limit(limit);
}

export async function listInstanceUsers(
    db: Database,
    { q, filter, limit, offset }: Page & { filter?: "admins" | "banned" },
) {
    const where: SQL | undefined = and(
        q ? or(ilike(user.name, contains(q)), ilike(user.email, contains(q))) : undefined,
        filter === "admins" ? eq(user.role, "admin") : undefined,
        filter === "banned" ? eq(user.banned, true) : undefined,
    );

    const [users, total] = await Promise.all([
        db
            .select({
                id: user.id,
                name: user.name,
                email: user.email,
                image: user.image,
                role: user.role,
                banned: user.banned,
                createdAt: user.createdAt,
            })
            .from(user)
            .where(where)
            .orderBy(desc(user.createdAt), user.id)
            .limit(limit)
            .offset(offset),
        db.$count(user, where),
    ]);

    const ids = users.map(({ id }) => id);

    const [memberships, sessions] = await Promise.all([
        db
            .select({ userId: member.userId, name: organization.name })
            .from(member)
            .innerJoin(organization, eq(organization.id, member.organizationId))
            .where(inArray(member.userId, ids))
            .orderBy(organization.name),
        db
            .select({ userId: session.userId, at: max(session.updatedAt) })
            .from(session)
            .where(and(inArray(session.userId, ids), gt(session.expiresAt, new Date())))
            .groupBy(session.userId),
    ]);

    const lastSeen = new Map(sessions.map((row) => [row.userId, row.at]));
    const byUser = Map.groupBy(memberships, ({ userId }) => userId);

    return {
        items: users.map(({ role, banned, ...account }) => ({
            ...account,
            isAdmin: role === "admin",
            isBanned: banned === true,
            organizations: (byUser.get(account.id) ?? []).map(({ name }) => name),
            // Better Auth renews a session at most once a day. Null when signed out everywhere.
            lastSeenAt: lastSeen.get(account.id) ?? null,
        })),
        total,
    };
}

export async function listInstanceOrganizations(db: Database, { q, limit, offset }: Page) {
    const where = q
        ? or(ilike(organization.name, contains(q)), ilike(organization.slug, contains(q)))
        : undefined;

    const [organizations, total] = await Promise.all([
        db
            .select({
                id: organization.id,
                name: organization.name,
                logo: organization.logo,
                createdAt: organization.createdAt,
            })
            .from(organization)
            .where(where)
            .orderBy(desc(organization.createdAt), organization.id)
            .limit(limit)
            .offset(offset),
        db.$count(organization, where),
    ]);

    const ids = organizations.map(({ id }) => id);

    const [members, clusterCounts, resourceCounts, activity] = await Promise.all([
        db
            .select({
                organizationId: member.organizationId,
                role: member.role,
                email: user.email,
            })
            .from(member)
            .innerJoin(user, eq(user.id, member.userId))
            .where(inArray(member.organizationId, ids)),
        db
            .select({ organizationId: clusters.organizationId, count: count() })
            .from(clusters)
            .where(inArray(clusters.organizationId, ids))
            .groupBy(clusters.organizationId),
        db
            .select({ organizationId: clusters.organizationId, count: count() })
            .from(resources)
            .innerJoin(projects, eq(projects.id, resources.projectId))
            .innerJoin(clusters, eq(clusters.id, projects.clusterId))
            .where(inArray(clusters.organizationId, ids))
            .groupBy(clusters.organizationId),
        db
            .select({ organizationId: auditLogs.organizationId, at: max(auditLogs.createdAt) })
            .from(auditLogs)
            .where(inArray(auditLogs.organizationId, ids))
            .groupBy(auditLogs.organizationId),
    ]);

    const membersOf = Map.groupBy(members, ({ organizationId }) => organizationId);
    const clustersOf = new Map(clusterCounts.map((row) => [row.organizationId, row.count]));
    const resourcesOf = new Map(resourceCounts.map((row) => [row.organizationId, row.count]));
    const activityOf = new Map(activity.map((row) => [row.organizationId, row.at]));

    return {
        items: organizations.map((item) => {
            const everyone = membersOf.get(item.id) ?? [];

            return {
                ...item,
                owners: everyone.flatMap(({ role, email }) => (isOwner(role) ? [email] : [])),
                members: everyone.length,
                clusters: clustersOf.get(item.id) ?? 0,
                resources: resourcesOf.get(item.id) ?? 0,
                lastActiveAt: activityOf.get(item.id) ?? null,
            };
        }),
        total,
    };
}
