import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import { deleteEmptyGroups } from "@clowder/db/groups";
import {
    clusters,
    kubernetesClusters,
    projects,
    resources,
    volumes,
} from "@clowder/db/schema/index";
import {
    claimUser,
    deleteClaim,
    manifestsUseClaim,
    storageClasses,
} from "@clowder/kubernetes/claims";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { projectNamespace } from "@clowder/kubernetes/manifests";
import { UcApiError, unwrap, type SidecarColumns } from "@clowder/uncloud";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import * as v from "valibot";

import { capabilityMissing, organizationProcedure, uncloudClient, uncloudMiddleware } from "..";

const id = v.pipe(v.string(), v.uuid());

/** Deletes a Docker volume from every machine that has one by its name. */
export async function deleteDockerVolume(volume: SidecarColumns & { name: string }) {
    const uc = uncloudClient(volume);

    const signal = AbortSignal.timeout(30_000);

    try {
        const found = await unwrap(
            uc.GET("/api/v1/volumes", {
                params: { query: { names: volume.name } },
                signal,
            }),
        );

        // Never forced: Docker refuses a volume a container still uses.
        for (const machine of new Set(found.items.map((item) => item.machineName))) {
            await unwrap(
                uc.DELETE("/api/v1/machines/{machine}/volumes/{volume}", {
                    params: { path: { machine, volume: volume.name } },
                    signal,
                }),
            ).catch((error) => {
                // Already gone is what we wanted.
                if (!(error instanceof UcApiError && error.status === 404)) throw error;
            });
        }
    } catch (error) {
        throw new ORPCError("BAD_GATEWAY", {
            message: `Could not delete "${volume.name}" from the cluster: ${
                error instanceof Error ? error.message : "the sidecar did not respond"
            }`,
        });
    }
}

/** Deletes the PersistentVolumeClaim behind a volume card, `<namespace>/<claim>`, and so its data. */
async function deleteKubernetesClaim(
    db: Pick<Database, "select">,
    volume: { clusterId: string; name: string },
) {
    const credentials = await kubernetesCredentials(db, volume.clusterId);

    if (!credentials)
        throw new ORPCError("PRECONDITION_FAILED", {
            message: "The Kubernetes cluster has no credentials.",
        });

    const client = kubernetesClient(credentials);
    const [namespace = "", claim = ""] = volume.name.split("/");
    const signal = AbortSignal.timeout(30_000);

    // A resource whose manifests still name the claim would use, or recreate empty, what's deleted,
    // whether or not a pod mounts it right now. Drafts count: they're what deploys next.
    const others = await db
        .select({
            name: resources.name,
            projectId: resources.projectId,
            spec: resources.spec,
            draftSpec: resources.draftSpec,
        })
        .from(resources)
        .innerJoin(projects, eq(projects.id, resources.projectId))
        .where(eq(projects.clusterId, volume.clusterId));

    const named = others.find(
        (other) =>
            projectNamespace(other.projectId) === namespace &&
            [other.spec, other.draftSpec].some((spec) => spec && manifestsUseClaim(spec, claim)),
    );

    if (named)
        throw new ORPCError("CONFLICT", {
            message: `"${named.name}" still uses "${claim}" in its manifests. Remove it from them, and deploy, first.`,
        });

    // Kubernetes would only put off deleting a claim a pod uses, then delete it once the pod stops.
    const user = await claimUser(client, namespace, claim, signal).catch(unreachable);

    if (user)
        throw new ORPCError("CONFLICT", {
            message: `Pod ${user} still mounts "${claim}". Remove it from the manifests that mount it and deploy them first.`,
        });

    await deleteClaim(client, namespace, claim, signal).catch(unreachable);
}

function unreachable(error: Error): never {
    throw new ORPCError("BAD_GATEWAY", {
        message: `Could not delete the volume from the cluster: ${error.message}`,
    });
}

export const volumesRouter = {
    // Volume cards on a cluster, free for a new sandbox to mount.
    listUnused: organizationProcedure
        .input(v.object({ clusterId: id }))
        // Checks the cluster belongs to the organization and is set up.
        .use(uncloudMiddleware)
        .handler(({ context: { db }, input }) =>
            db
                .select({
                    id: volumes.id,
                    name: volumes.name,
                    machine: volumes.machine,
                    createdAt: volumes.createdAt,
                })
                .from(volumes)
                .where(and(eq(volumes.clusterId, input.clusterId), isNotNull(volumes.resourceId)))
                .orderBy(desc(volumes.createdAt)),
        ),

    // A Kubernetes cluster's StorageClasses, so Settings only offers to grow a claim that can.
    storageClasses: organizationProcedure
        .input(v.object({ clusterId: id }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({ capabilities: kubernetesClusters.capabilities })
                .from(clusters)
                .innerJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
                .where(
                    and(
                        eq(clusters.id, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                );

            if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            capabilityMissing(cluster.capabilities, "volumes");

            const credentials = await kubernetesCredentials(db, input.clusterId);

            if (!credentials) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            return storageClasses(kubernetesClient(credentials), AbortSignal.timeout(10_000)).catch(
                (error: Error) => {
                    throw new ORPCError("BAD_GATEWAY", {
                        message: `Could not list the StorageClasses: ${error.message}`,
                    });
                },
            );
        }),

    // Deletes a volume card and its data: a Docker volume from every machine that has one by its
    // name, or a PersistentVolumeClaim.
    remove: organizationProcedure
        .input(v.object({ projectId: id, resourceId: id }))
        .handler(({ context: { db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const [volume] = await tx
                    .select({
                        id: volumes.id,
                        name: volumes.name,
                        clusterId: volumes.clusterId,
                        kind: clusters.kind,
                        sidecarUrl: clusters.sidecarUrl,
                        sidecarToken: clusters.sidecarToken,
                        sidecarCertificate: clusters.sidecarCertificate,
                    })
                    .from(volumes)
                    .innerJoin(resources, eq(resources.id, volumes.resourceId))
                    .innerJoin(projects, eq(projects.id, resources.projectId))
                    .innerJoin(clusters, eq(clusters.id, volumes.clusterId))
                    .where(
                        and(
                            eq(volumes.resourceId, input.resourceId),
                            eq(projects.id, input.projectId),
                            sql`${projects.isInternal} is not true`,
                            eq(clusters.organizationId, organizationId),
                        ),
                    )
                    .for("update", { of: volumes });

                if (!volume) throw new ORPCError("NOT_FOUND", { message: "Volume not found." });

                if (volume.kind === "kubernetes") await deleteKubernetesClaim(tx, volume);
                else await deleteDockerVolume(volume);

                await tx.delete(volumes).where(eq(volumes.id, volume.id));
                await tx.delete(resources).where(eq(resources.id, input.resourceId));
                await deleteEmptyGroups(tx, [input.projectId]);
            }),
        ),
};
