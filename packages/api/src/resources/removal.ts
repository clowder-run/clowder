import { ORPCError } from "@orpc/server";
import { runBounded } from "@clowder/config/run-bounded";
import type { Database } from "@clowder/db";
import { deleteEmptyGroups } from "@clowder/db/groups";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import {
    builders,
    clusterMonitoring,
    clusters,
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
    sandboxes,
    volumes,
} from "@clowder/db/schema/index";
import { unwrap, type UcClient } from "@clowder/uncloud";
import { kubernetesCredentials } from "@clowder/db/clusters";
import { uncloudClient } from "../index";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { removeFromKubernetes } from "@clowder/kubernetes/deploy";
import { namespacesOf } from "../environment-kind";
import { addVolumeCard, keepClaims } from "@clowder/db/volumes";
import { randomUUID } from "node:crypto";
import * as v from "valibot";
import YAML from "yaml";
import { prefixName, resourceComposePrefix } from "@clowder/uncloud/compose";
import { previewCompose } from "@clowder/uncloud/preview";
import { referencedIds } from "./variables";
import { removeBuiltImages } from "@clowder/uncloud/build";
import { machinesForVolumes } from "@clowder/uncloud/sandbox";
import { isPreview } from "../environment-kind";
import {
    ownReservedServices,
    reservedServices,
    snapshotServices,
} from "@clowder/uncloud/stale-services";
import { and, eq, gt, inArray, isNotNull, notInArray, sql } from "drizzle-orm";

type Resource = typeof resources.$inferSelect;

const REMOVE_CONCURRENCY = 5;

/** Refuses while a machine is offline, before anything that can't be undone is removed. */
export async function assertVolumesReachable(uc: UcClient) {
    await machinesForVolumes(uc, AbortSignal.timeout(30_000)).catch((error) => {
        throw new ORPCError("BAD_GATEWAY", {
            message: `Could not check the volumes: ${error instanceof Error ? error.message : "the sidecar did not respond"}`,
        });
    });
}

type Transaction = Pick<
    Database,
    "select" | "selectDistinct" | "selectDistinctOn" | "delete" | "insert" | "update" | "execute"
>;

/**
 * What a resource last put on the cluster: the Compose and prefix of its last deploy, and the
 * services of that deploy and of every failed or cancelled attempt that reached Uncloud: a later
 * deploy only removes what its predecessor's snapshot listed, so an attempt's extras outlive it.
 */
async function lastDeploy(tx: Transaction, resource: Resource) {
    const preview = await isPreview(tx, resource.environmentId);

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
        .orderBy(...liveDeploymentFirst)
        .limit(1);

    const attempted = await tx
        .select({ spec: deployments.spec, prefix: resourceDeploymentInputs.prefix })
        .from(deployments)
        .innerJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .where(
            and(
                eq(deployments.resourceId, resource.id),
                eq(deployments.name, "DeployResource"),
                // Nothing else outlives a preview, so it takes along what any of its deploys left.
                inArray(
                    deployments.status,
                    preview ? ["failed", "cancelled", "ready"] : ["failed", "cancelled"],
                ),
                // Progress starts as Uncloud starts deploying; an attempt stopped before created nothing.
                gt(deployments.progress, 0),
            ),
        );

    // Any attempt that got as far as building may have left images, even a failed one.
    const [built] = await tx
        .select({ id: deployments.id })
        .from(deployments)
        .where(and(eq(deployments.resourceId, resource.id), isNotNull(deployments.buildSpec)))
        .limit(1);

    // Resources deployed before snapshots were kept still know their last published spec.
    const spec = snapshot?.spec ?? resource.spec;

    // A preview's volumes are its own, even ones its Compose file pins a name for.
    const ran = (compose: string | null) =>
        compose && preview ? previewCompose(compose) : compose;

    const attempts = attempted.map((entry) => ({ ...entry, spec: ran(entry.spec) }));

    const deployed = {
        spec: ran(spec),
        prefix: snapshot?.prefix ?? resourceComposePrefix(resource) ?? "",
    };

    return {
        ...deployed,
        services: [...new Set([deployed, ...attempts].flatMap(snapshotServices))],
        volumes: [...new Set([deployed, ...(preview ? attempts : [])].flatMap(ownedVolumes))],
        builtImages: built !== undefined,
    };
}

const declaredVolumes = v.object({
    volumes: v.nullish(
        v.record(
            v.string(),
            // One that is malformed mustn't hide the others.
            v.fallback(
                v.nullish(
                    v.object({ external: v.optional(v.any()), name: v.optional(v.string()) }),
                ),
                null,
            ),
        ),
    ),
});

/** A Compose file's top-level volumes, its own and merged ones; none when it doesn't parse. */
export function composeVolumes(spec: string | null) {
    if (!spec?.trim()) return [];

    const document = YAML.parseDocument(spec, { merge: true });

    const resolve = <T>(node: T) => (YAML.isAlias(node) ? node.resolve(document) : node);

    // A merge of anything but maps, or an alias without its anchor, would throw, and hide the
    // volumes a draft does name.
    YAML.visit(document, {
        Pair: (_, { key, value }) => {
            if (!YAML.isScalar(key) || key.source !== "<<") return undefined;

            const source = resolve(value);

            if (YAML.isSeq(source))
                source.items = source.items.filter((item) => YAML.isMap(resolve(item)));
            else if (!YAML.isMap(source)) return YAML.visit.REMOVE;

            return undefined;
        },
        Alias: (_, alias) => (alias.resolve(document) ? undefined : new YAML.YAMLMap()),
    });

    try {
        const parsed = v.safeParse(declaredVolumes, document.toJS());

        return parsed.success ? Object.entries(parsed.output.volumes ?? {}) : [];
    } catch {
        return [];
    }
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

    // shortcut: a machine that's up but whose Docker doesn't answer is still missed, until the sidecar reports it.
    if (names.length) await assertVolumesReachable(uc);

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
async function removeKubernetesObjects(
    tx: Transaction,
    clusterId: string,
    removed: Resource[],
    namespaces: Map<string, string>,
) {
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
            namespace: namespaces.get(resource.environmentId)!,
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
                message: `"${names.get(id)}" is still deploying or building images. Try again once it's done.`,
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
        const target = referencedIds(other).find((id) => names.has(id));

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
        // An imported workload was never Clowder's: removing it deletes only its row, whatever
        // labels it carries, and its claims stay where they are.
        const owned = removed.filter((resource) => !resource.imported);

        const namespaces = await namespacesOf(
            tx,
            owned.map((resource) => resource.environmentId),
        );

        const claims = owned.length
            ? await removeKubernetesObjects(tx, clusterId, owned, namespaces)
            : new Map<string, string[]>();

        await tx.delete(resources).where(inArray(resources.id, ids));

        if (keepVolumes)
            for (const resource of owned)
                await keepClaims(
                    tx,
                    clusterId,
                    resource,
                    namespaces.get(resource.environmentId)!,
                    claims.get(resource.id) ?? [],
                );

        await deleteEmptyGroups(tx, [...new Set(removed.map((resource) => resource.projectId))]);

        return;
    }

    const uc = uncloudClient(cluster);

    // A user resource that took over one of Clowder's services by name never removes it; an
    // internal resource removes only the ones it runs itself (a builder its BuildKit).
    const internal = new Set(
        (
            await tx
                .select({ id: projects.id })
                .from(projects)
                .where(
                    and(
                        inArray(
                            projects.id,
                            removed.map((resource) => resource.projectId),
                        ),
                        eq(projects.isInternal, true),
                    ),
                )
        ).map((project) => project.id),
    );

    const clusterBuilders = await tx
        .select({
            resourceId: builders.resourceId,
            slug: resources.slug,
            settings: resources.settings,
        })
        .from(builders)
        .innerJoin(resources, eq(resources.id, builders.resourceId))
        .where(eq(builders.clusterId, clusterId));

    const [monitoring] = await tx
        .select({ resourceId: clusterMonitoring.resourceId })
        .from(clusterMonitoring)
        .where(eq(clusterMonitoring.clusterId, clusterId));

    const reserved = reservedServices(
        clusterBuilders,
        (
            await tx
                .select({ slug: sandboxes.slug })
                .from(sandboxes)
                .where(eq(sandboxes.clusterId, clusterId))
        ).map((sandbox) => sandbox.slug),
    );

    const ownReserved = (resource: Resource) =>
        internal.has(resource.projectId)
            ? ownReservedServices({
                  ...resource,
                  monitoring: resource.id === monitoring?.resourceId,
                  builder: clusterBuilders.some((builder) => builder.resourceId === resource.id),
              })
            : [];

    const deployed = [];

    for (const resource of removed)
        deployed.push({ resource, ...(await lastDeploy(tx, resource)) });

    // A deploy that still uses one of these services (it moved to another resource) holds its
    // lock; deleting the service underneath it would break that deploy.
    for (const service of new Set(deployed.flatMap((snapshot) => snapshot.services))) {
        const key = `stoat:resource-deploy:${clusterId}:service:${service}`;

        const { rows } = await tx.execute<{ free: boolean }>(
            sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS free`,
        );

        if (!rows[0]?.free)
            throw new ORPCError("CONFLICT", {
                message: `A deployment is using service "${service}". Try again once it's done.`,
            });
    }

    // What other resources' last deploys run stays, even if a failed attempt here touched it.
    const running = new Set(
        (
            await tx
                .selectDistinctOn([deployments.resourceId], {
                    spec: deployments.spec,
                    prefix: resourceDeploymentInputs.prefix,
                })
                .from(deployments)
                .innerJoin(resources, eq(resources.id, deployments.resourceId))
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .leftJoin(
                    resourceDeploymentInputs,
                    eq(resourceDeploymentInputs.deploymentId, deployments.id),
                )
                .where(
                    and(
                        eq(projects.clusterId, clusterId),
                        notInArray(deployments.resourceId, ids),
                        eq(deployments.name, "DeployResource"),
                        eq(deployments.status, "ready"),
                    ),
                )
                .orderBy(deployments.resourceId, ...liveDeploymentFirst)
        ).flatMap(snapshotServices),
    );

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
              deployed.flatMap((snapshot) => snapshot.volumes).filter((name) => !pinned.has(name)),
          )
        : new Map<string, string[]>();

    const stale = new Set(
        deployed.flatMap(({ resource, services }) => {
            const own = ownReserved(resource);

            return services.filter(
                (service) =>
                    !running.has(service) && (!reserved.has(service) || own.includes(service)),
            );
        }),
    );

    // Each may take its container's whole stop timeout.
    await runBounded([...stale], REMOVE_CONCURRENCY, async (service) => {
        const result = await uc
            .DELETE("/api/v1/services/{id}", {
                params: { path: { id: service } },
                signal: AbortSignal.timeout(30_000),
            })
            .catch(() => null);

        // Already gone is what we wanted.
        if (result && (result.response.ok || result.response.status === 404)) return;

        const reason = result?.error?.error ?? "the sidecar did not respond";

        throw new ORPCError("BAD_GATEWAY", {
            message: `Could not remove service "${service}" from the cluster: ${reason}`,
        });
    });

    // Leftover images only take up disk space, so they never keep a resource from going.
    await runBounded(deployed, REMOVE_CONCURRENCY, async (snapshot) => {
        if (snapshot.builtImages)
            await removeBuiltImages(
                uc,
                snapshot.resource.slug,
                new Set(),
                AbortSignal.timeout(30_000),
            ).catch(() => {});
    });

    await tx.delete(resources).where(inArray(resources.id, ids));

    for (const { resource, volumes: owned } of deployed) {
        for (const name of owned) {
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

            if (volume) await addVolumeCard(tx, resource, volume.id, name);
        }
    }

    await deleteEmptyGroups(tx, [...new Set(removed.map((resource) => resource.projectId))]);
}
