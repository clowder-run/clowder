import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { clusterMonitoring, clusters, projects, resources } from "@clowder/db/schema/index";
import { and, eq, sql } from "drizzle-orm";

export async function assertProjectVisible(
    db: Pick<Database, "select">,
    organizationId: string,
    projectId: string,
) {
    const [project] = await db
        .select({ id: projects.id, clusterId: projects.clusterId })
        .from(projects)
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(and(eq(projects.id, projectId), eq(clusters.organizationId, organizationId)))
        .limit(1);

    if (!project) {
        throw new ORPCError("NOT_FOUND", { message: "Project not found." });
    }

    return project;
}

/** The project, as a subquery, when it belongs to the organization and is not system-managed. */
export function editableProject(
    db: Pick<Database, "select">,
    organizationId: string,
    projectId: string,
) {
    return db
        .select({ id: projects.id })
        .from(projects)
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(
            and(
                eq(projects.id, projectId),
                sql`${projects.isInternal} is not true`,
                eq(clusters.organizationId, organizationId),
            ),
        );
}

/**
 * Excludes the monitoring stack, which Clowder versions and redeploys itself, for reads that show
 * a resource: imported workloads are shown, read-only.
 */
export const visibleResource = sql`${resources.id} not in (select ${clusterMonitoring.resourceId} from ${clusterMonitoring})`;

/**
 * Excludes what users can't change: the monitoring stack, and imported workloads, which Clowder
 * only shows and never applies, changes or deletes. The rest of an internal project, like Caddy,
 * is edited like any resource.
 */
export const editableResource = sql`(${visibleResource} and not ${resources.imported})`;

/** The project, as a subquery, when it belongs to the organization, internal ones included. */
export function organizationProject(
    db: Pick<Database, "select">,
    organizationId: string,
    projectId: string,
) {
    return db
        .select({ id: projects.id })
        .from(projects)
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(and(eq(projects.id, projectId), eq(clusters.organizationId, organizationId)));
}
