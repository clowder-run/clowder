import { and, eq, isNotNull, isNull, notExists, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { randomUUID } from "node:crypto";
import type { Database } from "./index";
import {
    clusterMonitoring,
    clusters,
    deployments,
    projects,
    resources,
    type ClusterInitializationConfiguration,
} from "./schema";
import { resourceSlug } from "./slug";

export async function getInitialization(db: Database, clusterId: string) {
    const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));

    if (!cluster?.initializationConfiguration || !cluster.initializationRequestedAt) {
        throw new Error("Cluster initialization has not been requested.");
    }

    return cluster;
}

type Transaction = Pick<Database, "select" | "insert">;

/**
 * The cluster's one system-managed project, holding monitoring and Caddy. Call with the cluster
 * row locked, so two callers never both create it.
 */
export async function ensureInternalProject(
    tx: Transaction,
    cluster: { id: string; name: string },
) {
    const [existing] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.clusterId, cluster.id), eq(projects.isInternal, true)))
        .limit(1);

    if (existing) return existing.id;

    const projectId = randomUUID();
    await tx.insert(projects).values({
        id: projectId,
        clusterId: cluster.id,
        name: `${cluster.name}-internal`,
        isInternal: true,
        description: "System-managed cluster services.",
    });

    return projectId;
}

export async function prepareMonitoring(
    db: Database,
    clusterId: string,
    encryptedPassword: string,
    template: string,
) {
    return db.transaction(async (tx) => {
        const [cluster] = await tx
            .select()
            .from(clusters)
            .where(eq(clusters.id, clusterId))
            .for("update");

        if (!cluster?.initializationConfiguration)
            throw new Error("Missing initialization configuration.");

        const [existing] = await tx
            .select()
            .from(clusterMonitoring)
            .where(eq(clusterMonitoring.clusterId, clusterId));

        if (existing) return existing;
        const projectId = await ensureInternalProject(tx, cluster);
        const resourceId = randomUUID();
        await tx.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "Monitoring",
            slug: resourceSlug("monitoring"),
            type: "compose",
            draftSpec: template,
            settings: cluster.initializationConfiguration,
        });

        const [state] = await tx
            .insert(clusterMonitoring)
            .values({
                clusterId,
                projectId,
                resourceId,
                encryptedPassword,
            })
            .returning();

        return state!;
    });
}

/** The monitoring template version last deployed successfully; 0 when none is recorded. */
export async function getMonitoringVersion(db: Database, clusterId: string) {
    const [row] = await db
        .select({ version: clusterMonitoring.templateVersion })
        .from(clusterMonitoring)
        .where(eq(clusterMonitoring.clusterId, clusterId));

    return row?.version ?? 0;
}

/**
 * Records `version` as deployed, unless the cluster's configuration changed since `deployed` was
 * read (say a new scrape interval): the stack running now is stale then, so the next sweep redeploys.
 */
export async function setMonitoringVersion(
    db: Database,
    clusterId: string,
    version: number,
    deployed: ClusterInitializationConfiguration,
) {
    await db.transaction(async (tx) => {
        // Locked, so a change of settings saved meanwhile is either seen here or marks it outdated after.
        const [current] = await tx
            .select({ id: clusters.id })
            .from(clusters)
            .where(
                and(
                    eq(clusters.id, clusterId),
                    sql`${clusters.initializationConfiguration} = ${JSON.stringify(deployed)}::jsonb`,
                ),
            )
            .for("update");

        if (current)
            await tx
                .update(clusterMonitoring)
                .set({ templateVersion: version })
                .where(eq(clusterMonitoring.clusterId, clusterId));
    });
}

/** Initialized clusters whose monitoring is older than `version`. Never lists newer ones. */
export function listOutdatedMonitoring(db: Database, version: number) {
    return db
        .select({ clusterId: clusters.id })
        .from(clusters)
        .innerJoin(clusterMonitoring, eq(clusterMonitoring.clusterId, clusters.id))
        .where(
            and(
                isNotNull(clusters.initializedAt),
                sql`coalesce(${clusterMonitoring.templateVersion}, 0) < ${version}`,
            ),
        );
}

/** With the `jobId` of its deployment, does nothing once that is cancelled, which settled the cluster. */
export async function setInitializationStatus(
    db: Database,
    clusterId: string,
    status: "running" | "retrying" | "failed" | "ready",
    error: string | null,
    jobId?: string,
) {
    const changes: PgUpdateSetSource<typeof clusters> = {
        initializationStatus: status,
        initializationError: error,
    };

    if (status === "ready") {
        changes.initializedAt = new Date();
        // A URL given when the cluster was created wins over the internal default.
        changes.greptimeUrl = sql`coalesce(${clusters.greptimeUrl}, 'http://clowder-monitoring-greptimedb.internal:4006')`;
    }

    await db
        .update(clusters)
        .set(changes)
        .where(
            and(
                eq(clusters.id, clusterId),
                isNull(clusters.initializedAt),
                jobId === undefined
                    ? undefined
                    : notExists(
                          db
                              .select({ id: deployments.id })
                              .from(deployments)
                              .where(
                                  and(
                                      eq(deployments.jobId, jobId),
                                      eq(deployments.status, "cancelled"),
                                  ),
                              ),
                      ),
            ),
        );
}

/** Replace stored monitoring credentials, e.g. after the app secret rotated. */
export async function updateMonitoringPassword(
    db: Database,
    clusterId: string,
    encryptedPassword: string,
) {
    await db
        .update(clusterMonitoring)
        .set({ encryptedPassword })
        .where(eq(clusterMonitoring.clusterId, clusterId));
}
