import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import {
    clusters,
    gitConnections,
    projects,
    resources,
    type DeploymentMetadata,
} from "@clowder/db/schema/index";
import { queueResourceDeployment } from "@clowder/workflows/runtime";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import { composeConfigFiles } from "@clowder/uncloud/compose";
import { editableResource } from "./access";
import { assertPushable, unpushedGitSource } from "./git";
import { getBoundGitRepository, getGitConnection, gitMessage } from "../connections";
import { removeResources } from "../../resources/removal";
import {
    configFilePath,
    deploymentSource,
    insertResourceDeployment,
    readComposeConfigFiles,
    validateResourceDeployment,
} from "../../resources/deployment";
import { pushGitFile, readGitHead } from "../../git";

// A deployable resource of the organization, with the cluster its project runs on.
export function deployTarget(
    db: Pick<Database, "select">,
    organizationId: string,
    input: { projectId: string; resourceId: string },
) {
    return db
        .select({ resource: resources, clusterId: projects.clusterId })
        .from(resources)
        .innerJoin(projects, eq(resources.projectId, projects.id))
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(
            and(
                eq(resources.id, input.resourceId),
                eq(projects.id, input.projectId),
                editableResource,
                eq(clusters.organizationId, organizationId),
            ),
        );
}

export const resourceDeployRouter = {
    deploy: organizationProcedure
        .meta(audit("resource.deploy", "resource", ["recreate", "force", "commit"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                recreate: v.optional(v.boolean(), false),
                // Commit on top of the branch's current head instead of failing when it moved.
                force: v.optional(v.boolean(), false),
                // Commit message used when the draft has changes that are not in Git yet.
                message: v.optional(gitMessage),
                // False ships Git-backed edits as overrides, left out of the branch until a commit.
                commit: v.optional(v.boolean(), true),
            }),
        )
        .handler(async ({ context: { db, organizationId, session }, input }) => {
            const [preview] = await deployTarget(db, organizationId, input);
            const staged = preview ? unpushedGitSource(preview.resource) : null;
            // A redeploy never commits edits; nothing can commit to a public repository either.
            const committing = input.commit && !input.recreate;
            const expected = committing && staged?.connectionId ? staged : null;

            if (preview && expected) assertPushable(preview.resource.type, expected.source.path);

            if (expected && !session?.user)
                throw new ORPCError("BAD_REQUEST", {
                    message: "Committing the draft to Git requires a signed-in user.",
                });

            // Resolved before the row lock, like pushGitSource: it opens its own transaction.
            const repo = expected
                ? await getGitConnection(
                      db,
                      organizationId,
                      expected.connectionId,
                      expected.source.repositoryUrl,
                      expected.source.branch,
                  )
                : null;

            const forcedRevision = repo && input.force ? await readGitHead(repo) : null;

            // Config files come from the commit the deployment records, or the head a forced push builds on.
            const gitSource = preview?.resource.gitSource;
            const connectionId = preview?.resource.gitConnectionId;
            const draft = preview?.resource.draftSpec;

            const configFiles =
                gitSource && draft && composeConfigFiles(draft).length > 0
                    ? await readComposeConfigFiles(
                          repo ??
                              (await getBoundGitRepository(
                                  db,
                                  organizationId,
                                  connectionId ?? null,
                                  gitSource.repositoryUrl,
                                  gitSource.branch,
                              )),
                          { ...gitSource, revision: forcedRevision ?? gitSource.revision },
                          draft,
                      )
                    : {};

            // Validate and push to Git before opening the DB transaction so external Git I/O
            // never holds a pool connection or row lock open.
            let pushed: Awaited<ReturnType<typeof pushGitFile>> | null = null;

            if (expected && repo && session?.user) {
                const [fresh] = await deployTarget(db, organizationId, input);

                if (!fresh)
                    throw new ORPCError("NOT_FOUND", { message: "Compose resource not found." });

                if (fresh.resource.pendingDelete)
                    throw new ORPCError("CONFLICT", {
                        message: "This resource is staged for deletion. Undo the delete first.",
                    });

                const freshUnpushed = unpushedGitSource(fresh.resource);

                if (
                    !freshUnpushed?.connectionId ||
                    freshUnpushed.connectionId !== expected.connectionId ||
                    freshUnpushed.source.repositoryUrl !== expected.source.repositoryUrl ||
                    freshUnpushed.source.branch !== expected.source.branch ||
                    freshUnpushed.source.revision !== expected.source.revision ||
                    fresh.resource.draftSpec !== draft
                )
                    throw new ORPCError("CONFLICT", {
                        message: "The Git source changed. Reload the resource before deploying.",
                    });

                const activeFiles = new Set(composeConfigFiles(fresh.resource.draftSpec ?? ""));

                const freshStagedFiles = Object.fromEntries(
                    Object.entries(fresh.resource.draftConfigFiles ?? {}).filter(([file]) =>
                        activeFiles.has(file),
                    ),
                );

                // Validate draft, references, builder, and active deployments before pushing.
                await validateResourceDeployment(db, fresh.resource, fresh.clusterId, {
                    ...configFiles,
                    ...freshStagedFiles,
                });

                const { source } = freshUnpushed;

                // The watched tree vouches only for configs inside it. With one outside, the push
                // must not move onto a newer head: the configs above were read at this revision.
                const configsOutside =
                    source.watchPath !== "." &&
                    composeConfigFiles(freshUnpushed.content).some(
                        (file) =>
                            !configFilePath(source.path, file).startsWith(`${source.watchPath}/`),
                    );

                pushed = await pushGitFile(repo, {
                    path: source.path,
                    content: freshUnpushed.content,
                    files: Object.entries(freshUnpushed.files).map(([file, content]) => ({
                        path: configFilePath(source.path, file),
                        content,
                    })),
                    expectedRevision: forcedRevision ?? source.revision,
                    message: input.message ?? `Deploy ${fresh.resource.name} from Clowder`,
                    author: { name: session.user.name, email: session.user.email },
                    watchPath: source.watchPath,
                    expectedTree: configsOutside ? undefined : source.tree,
                });
            }

            const id = await db.transaction(async (tx) => {
                const [row] = await deployTarget(tx, organizationId, input).for("update", {
                    of: resources,
                });

                if (!row)
                    throw new ORPCError("NOT_FOUND", { message: "Compose resource not found." });
                const { resource, clusterId } = row;

                if (resource.pendingDelete)
                    throw new ORPCError("CONFLICT", {
                        message: "This resource is staged for deletion. Undo the delete first.",
                    });

                // The config files were read before locking, at the commit and draft seen then.
                if (
                    Object.keys(configFiles).length > 0 &&
                    (resource.gitSource?.revision !== gitSource?.revision ||
                        resource.draftSpec !== draft)
                )
                    throw new ORPCError("CONFLICT", {
                        message: "The Git source changed. Reload the resource before deploying.",
                    });

                const [connection] = resource.gitConnectionId
                    ? await tx
                          .select({ provider: gitConnections.provider })
                          .from(gitConnections)
                          .where(eq(gitConnections.id, resource.gitConnectionId))
                    : [];

                const unpushed = unpushedGitSource(resource);
                const commits = Boolean(committing && unpushed?.connectionId);

                if (commits) {
                    if (
                        !pushed ||
                        !unpushed?.connectionId ||
                        unpushed.connectionId !== expected?.connectionId ||
                        unpushed.source.repositoryUrl !== expected.source.repositoryUrl ||
                        unpushed.source.branch !== expected.source.branch ||
                        unpushed.source.revision !== expected.source.revision
                    )
                        throw new ORPCError("CONFLICT", {
                            message:
                                "The Git source changed. Reload the resource before deploying.",
                        });
                }

                const active = new Set(composeConfigFiles(resource.draftSpec ?? ""));

                const stagedFiles = Object.fromEntries(
                    Object.entries(resource.draftConfigFiles ?? {}).filter(([file]) =>
                        active.has(file),
                    ),
                );

                // Files shipped differently from Git are overrides; a commit replaces the branch versions.
                const overrides = commits
                    ? []
                    : Object.entries(stagedFiles).flatMap(([file, content]) =>
                          configFiles[file] !== undefined && configFiles[file] !== content
                              ? [file]
                              : [],
                      );

                const effectiveGitSource =
                    commits && pushed && unpushed
                        ? { ...unpushed.source, ...pushed }
                        : resource.gitSource;

                const baseMetadata: DeploymentMetadata = effectiveGitSource
                    ? {
                          source: deploymentSource(connection?.provider ?? "generic"),
                          trigger: "manual",
                          // Sources synced before messages were recorded have none yet.
                          commit: effectiveGitSource.message
                              ? {
                                    sha: effectiveGitSource.revision,
                                    message: effectiveGitSource.message,
                                }
                              : undefined,
                      }
                    : {
                          source: resource.type === "manifests" ? "manifests" : "docker",
                          trigger: "manual",
                      };

                const metadata: DeploymentMetadata = overrides.length
                    ? { ...baseMetadata, configOverrides: overrides }
                    : baseMetadata;

                const deploymentId = await insertResourceDeployment(
                    tx,
                    db,
                    effectiveGitSource === resource.gitSource
                        ? resource
                        : { ...resource, gitSource: effectiveGitSource },
                    clusterId,
                    input.recreate,
                    metadata,
                    // Edited files ship as edited; the push above already committed them when committing.
                    { ...configFiles, ...stagedFiles },
                );

                if (!commits || !pushed || !unpushed?.connectionId) {
                    const remaining = Object.fromEntries(
                        Object.entries(stagedFiles).filter(
                            ([file, content]) => configFiles[file] !== content,
                        ),
                    );

                    if (
                        Object.keys(remaining).length !==
                        Object.keys(resource.draftConfigFiles ?? {}).length
                    )
                        await tx
                            .update(resources)
                            .set({
                                draftConfigFiles: Object.keys(remaining).length ? remaining : null,
                            })
                            .where(eq(resources.id, resource.id));

                    return deploymentId;
                }

                const { source } = unpushed;

                await tx
                    .update(resources)
                    .set({ gitSource: { ...source, ...pushed }, draftConfigFiles: null })
                    .where(eq(resources.id, resource.id));

                // Other Compose files in the same watched directory were at the old head too; their
                // own files are untouched, so they follow the branch instead of looking conflicted.
                // A forced push may sit on remote commits that changed them, so the watcher syncs
                // those siblings instead.
                if ((forcedRevision ?? source.revision) === source.revision)
                    await tx
                        .update(resources)
                        .set({
                            gitSource: sql`${resources.gitSource} || ${JSON.stringify({
                                revision: pushed.revision,
                                message: pushed.message,
                                tree: pushed.tree,
                            })}::jsonb`,
                        })
                        .where(
                            and(
                                eq(resources.gitConnectionId, unpushed.connectionId),
                                sql`${resources.id} <> ${resource.id}`,
                                sql`${resources.gitSource}->>'repositoryUrl' = ${source.repositoryUrl}`,
                                sql`${resources.gitSource}->>'branch' = ${source.branch}`,
                                sql`${resources.gitSource}->>'watchPath' is not distinct from ${source.watchPath ?? null}::text`,
                                sql`${resources.gitSource}->>'revision' = ${source.revision}`,
                                sql`${resources.gitSource}->>'path' <> ${source.path}`,
                            ),
                        );

                return deploymentId;
            });

            // The deployment row is the durable outbox if enqueue is temporarily unavailable.
            await queueResourceDeployment(id).catch(() => {});

            return { id, status: "queued" as const };
        }),
    // Railway's "Delete Service" on the canvas: staged like any other change, applied from the bar.
    setPendingDelete: organizationProcedure
        .meta(audit("resource.set_pending_delete", "resource", ["pendingDelete"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                pendingDelete: v.boolean(),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [row] = await deployTarget(db, organizationId, input);

            if (!row) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

            await db
                .update(resources)
                .set({ pendingDelete: input.pendingDelete })
                .where(eq(resources.id, row.resource.id));

            return { id: row.resource.id };
        }),
    // Removes the resources' services from the cluster, then the resources; their volumes stay on the
    // machines and on the canvas, as cards. One batch, so resources that reference each other can be
    // deleted together.
    deleteResource: organizationProcedure
        .meta(audit("resource.delete", "resource"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceIds: v.pipe(v.array(v.pipe(v.string(), v.uuid())), v.minLength(1)),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const rows = await tx
                    .select({ resource: resources, clusterId: projects.clusterId })
                    .from(resources)
                    .innerJoin(projects, eq(resources.projectId, projects.id))
                    .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                    .where(
                        and(
                            inArray(resources.id, input.resourceIds),
                            eq(projects.id, input.projectId),
                            sql`${projects.isInternal} is not true`,
                            eq(clusters.organizationId, organizationId),
                        ),
                    )
                    // A fixed lock order keeps two overlapping deletes from deadlocking.
                    .orderBy(asc(resources.id))
                    .for("update", { of: resources });

                if (rows.length === 0 || rows.length !== new Set(input.resourceIds).size)
                    throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                await removeResources(
                    tx,
                    rows[0]!.clusterId,
                    rows.map((row) => row.resource),
                    true,
                );

                return { ids: rows.map((row) => row.resource.id) };
            }),
        ),
};
