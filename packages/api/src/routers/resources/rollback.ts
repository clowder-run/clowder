import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { liveDeploymentFirst, newestDeploymentFirst } from "@clowder/db/deployments";
import {
    deployments,
    environments,
    projects,
    resourceDeploymentInputs,
    resources,
    type DeploymentMetadata,
    type ResourceGitSource,
} from "@clowder/db/schema/index";
import { hasUnreadableEnv, prefixName } from "@clowder/uncloud/compose";
import { pinnedVolumeName, volumeMounts } from "@clowder/uncloud/compose-volumes";
import { referenceEnv } from "@clowder/workflows/references";
import { queueResourceDeployment } from "@clowder/workflows/runtime";
import { and, eq, isNull, ne } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import YAML from "yaml";

import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import { databaseEngine } from "../../databases";
import { isPreview } from "../../environment-kind";
import { readGitFile } from "../../git";
import {
    insertResourceDeployment,
    isFromSource,
    commitBeforeRollback,
    shippedDraft,
} from "../../resources/deployment";
import { composeVolumes } from "../../resources/removal";
import {
    assertEnvironmentAccess,
    assertWrittenReferencesAllowed,
    canReadEveryReference,
    hasScopeIn,
    scope,
    type Access,
} from "../../scopes";
import { hideFileError } from "../../secrets";
import { getBoundGitRepository } from "../connections";
import { assertPrefixFree } from "../environments";
import { deployTarget } from "./deploy";

type Resource = typeof resources.$inferSelect;

const GIT_TIMEOUT_MS = 10_000;

const notRestorable = () =>
    new ORPCError("NOT_FOUND", {
        message: "This deployment can't be rolled back to: it never succeeded.",
    });

/** A resource's successful deployments with what they shipped. */
function readyDeployments(db: Pick<Database, "select">, resourceId: string, deploymentId?: string) {
    return db
        .select({
            spec: deployments.spec,
            metadata: deployments.metadata,
            env: resourceDeploymentInputs.env,
            prefix: resourceDeploymentInputs.prefix,
            configFiles: resourceDeploymentInputs.configFiles,
        })
        .from(deployments)
        .innerJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .where(
            and(
                eq(deployments.resourceId, resourceId),
                eq(deployments.name, "DeployResource"),
                eq(deployments.status, "ready"),
                deploymentId ? eq(deployments.id, deploymentId) : undefined,
            ),
        )
        .orderBy(...liveDeploymentFirst)
        .limit(1);
}

/** Older deployments don't say where they ran, so only someone who may read every value gets theirs. */
function assertSamePlace(access: Access, resource: Resource, metadata: DeploymentMetadata | null) {
    if (metadata?.environmentId === resource.environmentId) return;

    if (metadata?.environmentId)
        throw new ORPCError("CONFLICT", {
            message: `"${resource.name}" can't go back to this deployment: it ran in another environment.`,
        });

    if (!canReadEveryReference(access))
        throw new ORPCError("FORBIDDEN", {
            message:
                "This deployment is from before Clowder recorded its environment. Rolling back to it takes the Secrets and Credentials permissions for the whole organization.",
        });
}

function assertSameSource(source: ResourceGitSource | null, metadata: DeploymentMetadata | null) {
    const git = metadata?.git;
    const fromGit = metadata && metadata.source !== "docker" && metadata.source !== "manifests";

    // Every app source looks the same without its own path.
    if ((!git && fromGit) || (git && source?.app && git.app === undefined))
        throw new ORPCError("CONFLICT", {
            message:
                "This deployment is from before Clowder recorded what it deployed from Git, so it can't be rolled back to.",
        });

    if ((source || git) && !isFromSource(source, git))
        throw new ORPCError("CONFLICT", {
            message:
                "This deployment came from another source than the resource has now. Change its source back first.",
        });
}

/**
 * The volumes a Compose file's services mount, by their names on the cluster; none when it doesn't
 * parse, as a draft may not.
 */
function serviceVolumes(spec: string | null, prefix: string) {
    try {
        // Written out, so mounts inherited through YAML merges count too.
        const plain = YAML.stringify(YAML.parse(spec ?? "", { merge: true }));

        return volumeMounts(plain).map(({ service, volume }) => ({
            service,
            name: pinnedVolumeName(plain, volume) ?? prefixName(volume, prefix || undefined),
        }));
    } catch {
        return [];
    }
}

/**
 * Refuses bringing back a service that moved to another resource: it took its volume along by
 * pinning the volume's name, and two containers would write to it.
 */
async function assertServicesNotMoved(
    tx: Pick<Database, "select" | "selectDistinctOn">,
    clusterId: string,
    resource: Resource,
    target: { spec: string; prefix: string },
) {
    // A preview's volumes are its own, even ones its Compose file pins a name for.
    if (resource.type === "manifests" || (await isPreview(tx, resource.environmentId))) return;

    const current = [resource.spec, resource.draftSpec].map((spec) =>
        serviceVolumes(spec, target.prefix),
    );

    // One that either of them lacks comes back: a move changes the draft before it's deployed.
    const returning = serviceVolumes(target.spec, target.prefix).flatMap(({ service, name }) =>
        current.every((mounts) =>
            mounts.some((mount) => mount.service === service && mount.name === name),
        )
            ? []
            : [name],
    );

    if (returning.length === 0) return;

    // The newest deployment too: one that's queued may ship what the draft no longer has.
    const latest = tx
        .selectDistinctOn([deployments.resourceId], {
            resourceId: deployments.resourceId,
            spec: deployments.spec,
        })
        .from(deployments)
        .where(and(eq(deployments.clusterId, clusterId), eq(deployments.name, "DeployResource")))
        .orderBy(deployments.resourceId, newestDeploymentFirst)
        .as("latest");

    const others = await tx
        .select({
            name: resources.name,
            spec: resources.spec,
            draftSpec: resources.draftSpec,
            shipped: latest.spec,
        })
        .from(resources)
        .leftJoin(latest, eq(latest.resourceId, resources.id))
        .innerJoin(projects, eq(projects.id, resources.projectId))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .where(
            and(
                eq(projects.clusterId, clusterId),
                ne(resources.id, resource.id),
                isNull(environments.pullRequest),
            ),
        );

    const owner = others.find((other) =>
        [other.spec, other.draftSpec, other.shipped].some((spec) =>
            composeVolumes(spec).some(
                ([, volume]) => volume?.name !== undefined && returning.includes(volume.name),
            ),
        ),
    );

    if (owner)
        throw new ORPCError("CONFLICT", {
            message: `"${resource.name}" can't go back to this deployment: "${owner.name}" now uses one of its volumes.`,
        });
}

export const resourceRollbackRouter = {
    /** Deploys again what an earlier deployment shipped, which also becomes the resource's draft. */
    rollback: organizationProcedure
        .meta(scope("resources", "deploy"))
        .meta(audit("resource.rollback", "resource", ["deploymentId"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                deploymentId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const [preview] = await deployTarget(db, organizationId, input);

            if (!preview) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

            assertEnvironmentAccess(
                access,
                preview.resource.projectId,
                preview.resource.environmentId,
            );

            const [wanted] = await readyDeployments(db, input.resourceId, input.deploymentId);

            if (!wanted) throw notRestorable();

            const { gitSource: source, gitConnectionId: connectionId } = preview.resource;
            const revision = wanted.metadata?.git?.revision;

            // Read before the row lock, like deploy. Without Git the draft counts as not committed,
            // and a push of it as a conflict: a Git host that is down must not hold up a rollback.
            const committed =
                source && revision && revision !== source.revision
                    ? await getBoundGitRepository(
                          db,
                          organizationId,
                          connectionId,
                          source.repositoryUrl,
                          source.branch,
                      )
                          .then((repo) =>
                              readGitFile(
                                  repo,
                                  source.app ? null : source.path,
                                  source.watchPath,
                                  revision,
                                  GIT_TIMEOUT_MS,
                              ),
                          )
                          .catch(() => ({ blob: "", tree: "" }))
                    : source;

            const id = await db.transaction(async (tx) => {
                const [row] = await deployTarget(tx, organizationId, input).for("update", {
                    of: resources,
                });

                if (!row) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                const { resource, clusterId } = row;

                assertEnvironmentAccess(access, resource.projectId, resource.environmentId);

                if (!hasScopeIn(access, { domain: "resources", action: "write" }, resource))
                    throw new ORPCError("FORBIDDEN", {
                        message:
                            "Rolling back replaces the resource's configuration, so it also takes the permission to edit resources.",
                    });

                const [project] = await tx
                    .select({ isInternal: projects.isInternal })
                    .from(projects)
                    .where(eq(projects.id, resource.projectId));

                if (project?.isInternal)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Clowder's own services can't be rolled back.",
                    });

                if (resource.type === "database" || databaseEngine(resource))
                    throw new ORPCError("BAD_REQUEST", {
                        message:
                            "A database can't be rolled back: its data stays as it is now, and may not work with an older image or password. Restore a backup instead.",
                    });

                if (resource.pendingDelete)
                    throw new ORPCError("CONFLICT", {
                        message: "This resource is staged for deletion. Undo the delete first.",
                    });

                if (
                    resource.gitConnectionId !== connectionId ||
                    !isDeepStrictEqual(resource.gitSource, source)
                )
                    throw new ORPCError("CONFLICT", {
                        message: "The Git source changed. Try again.",
                    });

                const [target] = await readyDeployments(tx, resource.id, input.deploymentId);
                const [live] = await readyDeployments(tx, resource.id);

                if (!target?.spec || !live) throw notRestorable();

                const { spec, env, prefix, configFiles, metadata } = target;

                if (env === null)
                    throw new ORPCError("PRECONDITION_FAILED", {
                        message: "This deployment's Variables can't be decrypted.",
                    });

                assertSamePlace(access, resource, metadata);
                assertSameSource(resource.gitSource, metadata);

                // The prefix names the volumes too, so the services would start on others.
                if (prefix !== live.prefix)
                    throw new ORPCError("CONFLICT", {
                        message:
                            "This deployment named its services and volumes differently. Change Prefix names back in the resource's settings and deploy before rolling back to it.",
                    });

                await assertServicesNotMoved(tx, clusterId, resource, { spec, prefix });

                await assertWrittenReferencesAllowed(
                    tx,
                    access,
                    resource.projectId,
                    referenceEnv({ type: resource.type, settings: { env } }, spec),
                    // Going back is a way out of Variables that can't be decrypted.
                    hasUnreadableEnv(resource)
                        ? ""
                        : referenceEnv(resource, resource.draftSpec ?? resource.spec),
                    resource.id,
                );

                // After rollbacks that didn't finish, the commit from before the first of them.
                const replacedCommit =
                    (await commitBeforeRollback(tx, resource)) ??
                    (resource.gitSource
                        ? {
                              revision: resource.gitSource.revision,
                              message: resource.gitSource.message,
                              blob: resource.gitSource.blob,
                              tree: resource.gitSource.tree,
                          }
                        : undefined);

                const [restored] = await tx
                    .update(resources)
                    .set({
                        draftSpec: spec,
                        draftPulls: null,
                        ...shippedDraft(resource, { env, prefix, configFiles, metadata }),
                        gitSource: resource.gitSource &&
                            committed &&
                            metadata?.git && {
                                ...resource.gitSource,
                                revision: metadata.git.revision,
                                message: metadata.commit?.message ?? "",
                                blob: committed.blob,
                                tree: committed.tree,
                                // The next check for pushes would deploy the branch's head again.
                                autoDeploy: false,
                            },
                    })
                    .where(eq(resources.id, resource.id))
                    .returning();

                await assertPrefixFree(tx, clusterId, restored!);

                return insertResourceDeployment(
                    tx,
                    restored!,
                    clusterId,
                    // Kubernetes leaves pods running when only the ConfigMap they started with changes.
                    resource.type === "manifests",
                    {
                        source: resource.type === "manifests" ? "manifests" : "docker",
                        ...metadata,
                        trigger: "manual",
                        replacedCommit,
                        pull: undefined,
                        images: undefined,
                        urls: undefined,
                    },
                    configFiles,
                ).catch((error) => {
                    throw hideFileError(access, resource, error);
                });
            });

            // The deployment row is the durable outbox if enqueue is temporarily unavailable.
            await queueResourceDeployment(id).catch(() => {});

            return { id, status: "queued" as const };
        }),
};
