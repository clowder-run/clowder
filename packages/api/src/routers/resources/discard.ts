import { ORPCError } from "@orpc/server";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import {
    clusters,
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import { assertEnvironmentAccess, scope } from "../../scopes";
import { composeResourceTypes } from "../../databases";
import { removeResources } from "../../resources/removal";
import { editableResource } from "./access";
import { isFromSource, shippedDraft } from "../../resources/deployment";

export const resourceDiscardRouter = {
    /**
     * Railway's "Discard" on staged changes: each resource goes back to what it last deployed
     * with, and one that never deployed is removed. Done together, because one canvas edit can
     * span resources (a service moved out of a group changes both).
     */
    discardChanges: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.discard_changes", "resource"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceIds: v.pipe(
                    v.array(v.pipe(v.string(), v.uuid())),
                    v.minLength(1),
                    v.maxLength(1000),
                ),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const [project] = await tx
                    .select({ clusterId: projects.clusterId })
                    .from(projects)
                    .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                    .where(
                        and(
                            eq(projects.id, input.projectId),
                            eq(clusters.organizationId, organizationId),
                        ),
                    )
                    .limit(1);

                if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

                const rows = await tx
                    .select()
                    .from(resources)
                    .where(
                        and(
                            inArray(resources.id, input.resourceIds),
                            eq(resources.projectId, input.projectId),
                            editableResource,
                        ),
                    )
                    .for("update");

                if (rows.length !== new Set(input.resourceIds).size)
                    throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                for (const row of rows)
                    assertEnvironmentAccess(access, row.projectId, row.environmentId);

                // A bucket or sandbox is never deployed from a draft, so its only staged change is a deletion.
                const buckets = rows.filter(
                    (row) => row.type === "bucket" || row.type === "sandbox",
                );

                if (buckets.length)
                    await tx
                        .update(resources)
                        .set({ pendingDelete: false })
                        .where(
                            inArray(
                                resources.id,
                                buckets.map((row) => row.id),
                            ),
                        );

                // Manifests revert the same way: their spec and env are restored as text.
                const compose = rows.filter(
                    (row) =>
                        row.type === "manifests" ||
                        composeResourceTypes.some((type) => type === row.type),
                );

                const drafts = compose.filter((row) => !row.spec?.trim());

                const live = compose.filter((row) => row.spec?.trim());

                for (const row of live) {
                    const [last] = await tx
                        .select({
                            env: resourceDeploymentInputs.env,
                            prefix: resourceDeploymentInputs.prefix,
                            configFiles: resourceDeploymentInputs.configFiles,
                            metadata: deployments.metadata,
                        })
                        .from(deployments)
                        .innerJoin(
                            resourceDeploymentInputs,
                            eq(resourceDeploymentInputs.deploymentId, deployments.id),
                        )
                        .where(
                            and(
                                eq(deployments.resourceId, row.id),
                                eq(deployments.name, "DeployResource"),
                                eq(deployments.status, "ready"),
                            ),
                        )
                        .orderBy(...liveDeploymentFirst)
                        .limit(1);

                    const env = last?.env;

                    if (env === null)
                        throw new ORPCError("PRECONDITION_FAILED", {
                            message: `"${row.name}" can't go back: the Variables it last deployed with can't be decrypted.`,
                        });

                    const git = last?.metadata?.git;

                    // A rollback that didn't finish leaves the source on its commit. With auto-deploy on,
                    // the source follows the branch instead.
                    const moved =
                        git &&
                        !row.gitSource?.autoDeploy &&
                        row.gitSource?.revision !== git.revision &&
                        isFromSource(row.gitSource, git);

                    await tx
                        .update(resources)
                        .set({
                            draftSpec: row.spec,
                            // Without the commit's own ids, a push has to be confirmed.
                            ...(moved && {
                                gitSource: {
                                    ...row.gitSource!,
                                    revision: git.revision,
                                    message: last.metadata?.commit?.message ?? "",
                                    blob: "",
                                    tree: "",
                                },
                            }),
                            // Deploys before inputs were recorded only know their Compose; keep the rest.
                            ...(last && env !== undefined
                                ? shippedDraft(row, { ...last, env })
                                : { draftConfigFiles: null }),
                            pendingDelete: false,
                        })
                        .where(eq(resources.id, row.id));
                }

                // Never deployed, so nothing runs for it: discarding the change removes it. Live
                // resources are restored first, so their staged references to a draft don't block it.
                await removeResources(tx, project.clusterId, drafts);

                return { restored: live.length, removed: drafts.length };
            }),
        ),
};
