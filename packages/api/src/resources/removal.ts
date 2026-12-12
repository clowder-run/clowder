import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { deleteEmptyGroups } from "@clowder/db/groups";
import {
    clusters,
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
    volumes,
} from "@clowder/db/schema/index";
import { unwrap, type UcClient } from "@clowder/uncloud";
import { kubernetesCredentials } from "@clowder/db/clusters";
import { uncloudClient } from "../index";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { removeFromKubernetes } from "@clowder/kubernetes/deploy";
import { projectNamespace } from "@clowder/kubernetes/manifests";
import { addVolumeCard, keepClaims } from "@clowder/db/volumes";
import { randomUUID } from "node:crypto";
import * as v from "valibot";
import YAML from "yaml";
import { prefixName, resourceComposePrefix } from "@clowder/uncloud/compose";
import { referencedResourceIds, referenceEnv } from "@clowder/workflows/references";
import { removeBuiltImages } from "@clowder/uncloud/build";
import { snapshotServices } from "@clowder/uncloud/stale-services";
import { and, desc, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";

type Resource = typeof resources.$inferSelect;

type Transaction = Pick<
    Database,
    "select" | "selectDistinct" | "delete" | "insert" | "update" | "execute"
>;

/** What a resource last put on the cluster: the Compose and prefix of its last deploy. */
async function lastDeploy(tx: Transaction, resource: Resource) {
    const [snapshot] = await tx
        .select({
            spec: deployments.spec,
            prefix: resourceDeploymentInputs.prefix,
        })
        .from(deployments)
        .leftJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .where(
            and(
                eq(deployments.resourceId, resource.id),
                eq(deployments.name, "DeployResource"),
                eq(deployments.status, "ready"),
            ),
        )
        .orderBy(desc(deployments.finishedAt), desc(deployments.createdAt))
        .limit(1);

    // Any attempt that got as far as building may have left images, even a failed one.
    const [built] = await tx
        .select({ id: deployments.id })
        .from(deployments)
        .where(and(eq(deployments.resourceId, resource.id), isNotNull(deployments.buildSpec)))
        .limit(1);

    // Resources deployed before snapshots were kept still know their last published spec.
    return {
        spec: snapshot?.spec ?? resource.spec,
        prefix: snapshot?.prefix ?? resourceComposePrefix(resource) ?? "",
        builtImages: built !== undefined,
    };
}

const declaredVolumes = v.object({
    volumes: v.nullish(
        v.record(
            v.string(),
            v.nullish(v.object({ external: v.optional(v.any()), name: v.optional(v.string()) })),
        ),
    ),
});

/** A Compose file's top-level volumes; none when it doesn't parse. */
function composeVolumes(spec: string | null) {
    if (!spec?.trim()) return [];

    const parsed = v.safeParse(declaredVolumes, YAML.parseDocument(spec).toJS());

    return parsed.success ? Object.entries(parsed.output.volumes ?? {}) : [];
}

/**
 * The volumes a deploy created for this resource alone, by their names on the cluster. External and
 * `name:`-pinned ones may belong to another stack, so they are never claimed.
 */
function ownedVolumes(snapshot: { spec: string | null; prefix: string }) {
    // shortcut: with prefixes off, resources can share a volume name; claim none until that's tracked.
    if (!snapshot.prefix) return [];

    // A snapshot that doesn't parse was never deployed, so it created nothing.
    return composeVolumes(snapshot.spec).flatMap(([name, volume]) =>
        volume?.external || volume?.name ? [] : [prefixName(name, snapshot.prefix)],
    );
}

/** The machines that have each of `names`; a volume that never got created has none. */
async function existingVolumes(uc: UcClient, names: string[]) {
    const machines = new Map<string, string[]>();

    // One name per call: the items don't say which name they matched.
    for (const name of names) {
        const found = await unwrap(
            uc.GET("/api/v1/volumes", {
                params: { query: { names: name } },
                signal: AbortSignal.timeout(30_000),
            }),
        ).catch((error) => {
            throw new ORPCError("BAD_GATEWAY", {
                message: `Could not list the volumes to keep: ${error instanceof Error ? error.message : "the sidecar did not respond"}`,
            });
        });

        if (found.items.length)
            machines.set(
                name,
                found.items.map((item) => item.machineName),
            );
    }

    return machines;
}

/**
 * Deletes the objects each resource put on a Kubernetes cluster, before its row goes. Returns the
 * PersistentVolumeClaims each kept, by resource id.
 */
async function removeKubernetesObjects(tx: Transaction, clusterId: string, removed: Resource[]) {
    // Every resource is cleaned up, since deployment history can be deleted. Only when none has a
    // published spec or a recorded attempt may an unreachable cluster be skipped, so drafts still go.
    const attempted = await tx
        .selectDistinct({ resourceId: deployments.resourceId })
        .from(deployments)
        .where(
            and(
                eq(deployments.name, "DeployResource"),
                inArray(
                    deployments.resourceId,
                    removed.map((resource) => resource.id),
                ),
            ),
        );

    const recorded = new Set(attempted.map((row) => row.resourceId));

    const required = removed.some((resource) => resource.spec?.trim() || recorded.has(resource.id));

    const credentials = await kubernetesCredentials(tx, clusterId);

    if (!credentials) {
        if (required) throw new Error("The Kubernetes cluster has no credentials.");

        return new Map<string, string[]>();
    }

    return await removeFromKubernetes(
        kubernetesClient(credentials),
        removed.map((resource) => ({
            namespace: projectNamespace(resource.projectId),
            resourceId: resource.id,
        })),
        AbortSignal.timeout(60_000),
    ).catch((error) => {
        if (!required) return new Map<string, string[]>();

        const reason = error instanceof Error ? error.message : "the API server did not respond";

        throw new ORPCError("BAD_GATEWAY", {
            message: `Could not remove the resources from the cluster: ${reason}`,
        });
    });
}

/**
 * Deletes compose resources of one cluster, after removing their services from it. Refuses
 * while a resource is still deploying, is a bucket or sandbox (those clean up through their
 * own jobs), is a volume card, or is referenced by a resource that stays. Volumes (and
 * PersistentVolumeClaims) are left on the cluster, so data is never destroyed as a side effect;
 * with `keepVolumes`, the ones each resource owned take its place on the canvas as cards, to be
 * deleted from there. Callers lock the rows and
 * run this in a transaction; a failed removal leaves the rows, and a retry skips services that are
 * already gone.
 */
export async function removeResources(
    tx: Transaction,
    clusterId: string,
    removed: Resource[],
    keepVolumes = false,
) {
    if (!removed.length) return;
    const ids = removed.map((resource) => resource.id);
    const names = new Map(removed.map((resource) => [resource.id, resource.name]));

    const bucket = removed.find((resource) => resource.type === "bucket");

    if (bucket)
        throw new ORPCError("CONFLICT", {
            message: `Delete the S3 bucket "${bucket.name}" from its settings first.`,
        });

    // A sandbox's VM is removed by its own DestroySandbox job, which then deletes the resource.
    const sandbox = removed.find((resource) => resource.type === "sandbox");

    if (sandbox)
        throw new ORPCError("CONFLICT", {
            message: `Destroy the sandbox "${sandbox.name}" first.`,
        });

    // Deleting a volume card deletes its data, so it is never a side effect of removing something else.
    const volume = removed.find((resource) => resource.type === "volume");

    if (volume)
        throw new ORPCError("CONFLICT", { message: `Delete the volume "${volume.name}" first.` });

    const [active] = await tx
        .select({ resourceId: deployments.resourceId })
        .from(deployments)
        .where(
            and(
                inArray(deployments.resourceId, ids),
                inArray(deployments.status, ["queued", "running"]),
            ),
        )
        .limit(1);

    if (active)
        throw new ORPCError("CONFLICT", {
            message: `"${names.get(active.resourceId!)}" is deploying. Cancel or wait for the deployment first.`,
        });

    // Builds hold their builder's deploy lock shared, so a builder isn't removed underneath
    // another resource's build. Held until commit, so none starts meanwhile either.
    for (const id of ids) {
        const key = `stoat:resource-deploy:${clusterId}:resource:${id}`;

        const { rows } = await tx.execute<{ free: boolean }>(
            sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS free`,
        );

        if (!rows[0]?.free)
            throw new ORPCError("CONFLICT", {
                message: `"${names.get(id)}" is building images for another resource. Wait for its deployment to finish first.`,
            });
    }

    // Every other resource on the cluster that would be left with a dangling reference.
    const others = await tx
        .select({
            name: resources.name,
            type: resources.type,
            settings: resources.settings,
            spec: resources.spec,
            draftSpec: resources.draftSpec,
        })
        .from(resources)
        .innerJoin(projects, eq(resources.projectId, projects.id))
        .where(
            and(
                eq(projects.clusterId, clusterId),
                notInArray(resources.id, ids),
                sql`${projects.isInternal} is not true`,
            ),
        );

    for (const other of others) {
        const target = referencedResourceIds(
            referenceEnv(other, other.draftSpec ?? other.spec),
        ).find((id) => names.has(id));

        if (target)
            throw new ORPCError("CONFLICT", {
                message: `"${other.name}" still references "${names.get(target)}". Remove the reference from its variables first.`,
            });
    }

    const [cluster] = await tx
        .select({
            kind: clusters.kind,
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
        })
        .from(clusters)
        .where(eq(clusters.id, clusterId))
        .limit(1);

    if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

    if (cluster.kind === "kubernetes") {
        const claims = await removeKubernetesObjects(tx, clusterId, removed);

        await tx.delete(resources).where(inArray(resources.id, ids));

        if (keepVolumes)
            for (const resource of removed)
                await keepClaims(
                    tx,
                    clusterId,
                    resource.projectId,
                    resource.groupId,
                    projectNamespace(resource.projectId),
                    claims.get(resource.id) ?? [],
                );

        await deleteEmptyGroups(tx, [...new Set(removed.map((resource) => resource.projectId))]);

        return;
    }

    const uc = uncloudClient(cluster);

    const deployed = [];

    for (const resource of removed)
        deployed.push({ resource, ...(await lastDeploy(tx, resource)) });

    // Asked before anything is removed, so an unreachable sidecar changes nothing.
    // A moved service keeps its volume by pinning the old name with `name:`; that volume is in use.
    const pinned = new Set(
        others.flatMap((other) =>
            [other.spec, other.draftSpec].flatMap((spec) =>
                composeVolumes(spec).flatMap(([, volume]) => (volume?.name ? [volume.name] : [])),
            ),
        ),
    );

    const kept = keepVolumes
        ? await existingVolumes(
              uc,
              deployed.flatMap(ownedVolumes).filter((name) => !pinned.has(name)),
          )
        : new Map<string, string[]>();

    for (const snapshot of deployed) {
        for (const service of snapshotServices(snapshot)) {
            const result = await uc
                .DELETE("/api/v1/services/{id}", {
                    params: { path: { id: service } },
                    signal: AbortSignal.timeout(30_000),
                })
                .catch(() => null);

            // Already gone is what we wanted.
            if (result && (result.response.ok || result.response.status === 404)) continue;

            const reason = result?.error?.error ?? "the sidecar did not respond";

            throw new ORPCError("BAD_GATEWAY", {
                message: `Could not remove service "${service}" from the cluster: ${reason}`,
            });
        }

        // Leftover images only take up disk space, so they never keep a resource from going.
        if (snapshot.builtImages)
            await removeBuiltImages(
                uc,
                snapshot.resource.slug,
                new Set(),
                AbortSignal.timeout(30_000),
            ).catch(() => {});
    }

    await tx.delete(resources).where(inArray(resources.id, ids));

    for (const { resource, ...snapshot } of deployed) {
        for (const name of ownedVolumes(snapshot)) {
            const machines = kept.get(name);

            if (!machines) continue;

            // Already tracked, say by a card left from an earlier delete: nothing new to show.
            const [volume] = await tx
                .insert(volumes)
                .values({
                    id: randomUUID(),
                    clusterId,
                    name,
                    machine: machines.length === 1 ? machines[0] : null,
                })
                .onConflictDoNothing()
                .returning({ id: volumes.id });

            if (volume)
                await addVolumeCard(tx, resource.projectId, resource.groupId, volume.id, name);
        }
    }

    await deleteEmptyGroups(tx, [...new Set(removed.map((resource) => resource.projectId))]);
}
