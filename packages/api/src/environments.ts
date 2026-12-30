import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import {
    clusters,
    environments,
    kubernetesClusters,
    projects,
    resources,
    volumes,
} from "@clowder/db/schema/index";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import * as v from "valibot";
import { uncloudClient } from ".";
import { assertVolumesReachable, removeResources } from "./resources/removal";
import { removeVolumeCards } from "./routers/volumes";

/** Which of the project's environments; production, which has the project's id, when left out. */
export const environmentIdInput = v.optional(v.pipe(v.string(), v.uuid()));

/** A namespace Clowder may deploy into. */
export const namespaceName = v.pipe(
    v.string(),
    v.trim(),
    v.maxLength(63),
    v.regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/u, "Use lowercase letters, digits and dashes."),
    v.check(
        (name) => !/^(kube|clowder)-/u.test(name),
        "Namespaces starting with kube- or clowder- are reserved.",
    ),
);

/** A Kubernetes namespace of the user's own; one is generated when left out. */
export const namespaceInput = v.optional(namespaceName);

/** Held until `tx` ends by whatever takes one of the cluster's namespaces or edits their list. */
export async function lockNamespaces(tx: Pick<Database, "execute">, clusterId: string) {
    await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`clowder/namespace/${clusterId}`}, 0))`,
    );
}

/**
 * Checks a new environment on the cluster can take `namespace`: each has its own, since copies
 * keep their object names, and a cluster limited to some namespaces needs one of them. Run in the
 * transaction that saves it, which holds the lock until then.
 */
export async function assertNamespaceFree(
    tx: Pick<Database, "select" | "execute">,
    clusterId: string,
    namespace: string | undefined,
) {
    // First, so the namespaces read next can't be edited until this commits.
    await lockNamespaces(tx, clusterId);

    const [cluster] = await tx
        .select({ kind: clusters.kind, namespaces: kubernetesClusters.namespaces })
        .from(clusters)
        .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
        .where(eq(clusters.id, clusterId));

    if (namespace && cluster?.kind !== "kubernetes")
        throw new ORPCError("BAD_REQUEST", {
            message: "Only Kubernetes clusters have namespaces.",
        });

    if (cluster?.namespaces && !(namespace && cluster.namespaces.includes(namespace)))
        throw new ORPCError("BAD_REQUEST", {
            message: `Pick one of this cluster's namespaces: ${cluster.namespaces.join(", ")}.`,
        });

    if (!namespace) return;

    const [taken] = await tx
        .select({ project: projects.name, environment: environments.name })
        .from(environments)
        .innerJoin(projects, eq(projects.id, environments.projectId))
        .where(and(eq(projects.clusterId, clusterId), eq(environments.namespace, namespace)));

    if (taken)
        throw new ORPCError("CONFLICT", {
            message: `"${taken.project}" already uses the namespace "${namespace}" for ${taken.environment}.`,
        });
}

/** The environment's id once it is known to belong to `projectId`, whose access the caller checked. */
export async function projectEnvironment(
    db: Pick<Database, "select">,
    projectId: string,
    environmentId: string | undefined,
) {
    const [environment] = await db
        .select({ id: environments.id })
        .from(environments)
        .where(
            and(
                eq(environments.id, environmentId ?? projectId),
                eq(environments.projectId, projectId),
            ),
        );

    if (!environment) throw new ORPCError("NOT_FOUND", { message: "Environment not found." });

    return environment.id;
}

/**
 * Removes every resource `scope` selects from the cluster, for deleting a project or an
 * environment. Volume cards refuse it, unless `deleteVolumes` deletes them and their data too,
 * once the services that used them are gone.
 */
export async function removeAllResources(
    tx: Parameters<typeof removeResources>[0],
    clusterId: string,
    scope: SQL | undefined,
    deleteVolumes: boolean,
) {
    const owned = await tx.select().from(resources).where(scope).for("update");

    if (deleteVolumes) {
        // A sandbox's volume may be on another cluster than its project.
        const holding = await tx
            .select()
            .from(clusters)
            .where(
                and(
                    eq(clusters.kind, "uncloud"),
                    inArray(
                        clusters.id,
                        tx
                            .select({ id: volumes.clusterId })
                            .from(volumes)
                            .innerJoin(resources, eq(resources.id, volumes.resourceId))
                            .where(scope),
                    ),
                ),
            );

        for (const cluster of holding) await assertVolumesReachable(uncloudClient(cluster));
    }

    // Without `deleteVolumes`, removeResources refuses the cards.
    await removeResources(
        tx,
        clusterId,
        owned.filter((resource) => !deleteVolumes || resource.type !== "volume"),
        deleteVolumes,
    );

    if (!deleteVolumes) return;

    // Includes the cards removeResources just left for the volumes it kept.
    const cards = await tx
        .select({ id: resources.id })
        .from(resources)
        .where(and(scope, eq(resources.type, "volume")));

    // Their workloads were only just deleted, so their pods may still mount them.
    await removeVolumeCards(
        tx,
        cards.map((card) => card.id),
        60_000,
    );
}
