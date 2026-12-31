import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import {
    clusters,
    deployments,
    gitConnections,
    projects,
    resourceDeploymentInputs,
    resources,
    type DeploymentMetadata,
} from "@clowder/db/schema/index";
import { organizationLogins, readableLogins } from "@clowder/db/registry-logins";
import { queueResourceDeployment } from "@clowder/workflows/runtime";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import { assertEnvironmentAccess, scope } from "../../scopes";
import { assertPublishable, hideFileError } from "../../secrets";
import { mayBuild } from "@clowder/uncloud/build-spec";
import { composeConfigFiles, resourceComposePrefix, resourceEnv } from "@clowder/uncloud/compose";
import { changingVariables } from "../../project-graph";
import { deploysAsIs, imagePulls, projectCluster, pullCandidate } from "../../image-pulls";
import { editableResource } from "./access";
import { assertPushable, committedSpec, unpushedGitSource } from "./git";
import { getBoundGitRepository, getGitConnection, gitMessage } from "../connections";
import { removeResources } from "../../resources/removal";
import { shipsWhatFailed } from "../../resources/retry";
import {
    configFilePath,
    deploymentSource,
    insertResourceDeployment,
    readComposeConfigFiles,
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

/** What a resource's latest successful deployment shipped. */
async function liveDeployment(db: Pick<Database, "select">, resourceId: string) {
    const [live] = await db
        .select({
            id: deployments.id,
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
                eq(deployments.resourceId, resourceId),
                eq(deployments.name, "DeployResource"),
                eq(deployments.status, "ready"),
            ),
        )
        .orderBy(...liveDeploymentFirst)
        .limit(1);

    return live;
}

/** What a resource's latest deployment shipped, whether or not it worked. */
async function latestAttempt(db: Pick<Database, "select">, resourceId: string) {
    const [latest] = await db
        .select({
            id: deployments.id,
            status: deployments.status,
            spec: deployments.spec,
            metadata: deployments.metadata,
            env: resourceDeploymentInputs.env,
            prefix: resourceDeploymentInputs.prefix,
            configFiles: resourceDeploymentInputs.configFiles,
            recreate: resourceDeploymentInputs.recreate,
        })
        .from(deployments)
        .leftJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .where(and(eq(deployments.resourceId, resourceId), eq(deployments.name, "DeployResource")))
        .orderBy(desc(deployments.createdAt))
        .limit(1);

    return latest;
}

/** Each resource's Variables the next deploy changes, through other resources too, like on the canvas. */
async function changedVariables(tx: Pick<Database, "selectDistinctOn">, environmentId: string) {
    const rows = await tx
        .selectDistinctOn([resources.id], {
            id: resources.id,
            slug: resources.slug,
            type: resources.type,
            spec: resources.spec,
            draftSpec: resources.draftSpec,
            settings: resources.settings,
            deploymentId: resourceDeploymentInputs.deploymentId,
            env: resourceDeploymentInputs.env,
        })
        .from(resources)
        .leftJoin(
            deployments,
            and(
                eq(deployments.resourceId, resources.id),
                eq(deployments.name, "DeployResource"),
                ne(deployments.status, "cancelled"),
            ),
        )
        .leftJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .where(eq(resources.environmentId, environmentId))
        .orderBy(resources.id, desc(deployments.createdAt));

    return changingVariables(
        rows.map(({ deploymentId, env, ...row }) => ({
            ...row,
            attempted: deploymentId ? { env } : null,
        })),
    );
}

/** Whether a deploy would ship the Variables, prefix, config files and sources of `live`. */
async function shipsWhatRuns(
    tx: Pick<Database, "select" | "selectDistinctOn">,
    resource: typeof resources.$inferSelect,
    configFiles: Record<string, string>,
    live: NonNullable<Awaited<ReturnType<typeof liveDeployment>>>,
) {
    return (
        live.env === resourceEnv(resource) &&
        live.prefix === (resourceComposePrefix(resource) ?? "") &&
        isDeepStrictEqual(live.configFiles, configFiles) &&
        // Pushes that change nothing of a resource move its commit too, which only builds read.
        (!mayBuild(resource.spec ?? "") ||
            live.metadata?.git?.revision === resource.gitSource?.revision) &&
        !(await changedVariables(tx, resource.environmentId)).get(resource.id)?.size
    );
}

const pullInput = v.object({ pull: v.pipe(v.array(v.string()), v.minLength(1)) });

/** The services a deploy pulls again, for the audit log. */
function pulledServices<TInput>(rawInput: TInput) {
    const parsed = v.safeParse(pullInput, rawInput);

    return parsed.success ? { pull: parsed.output.pull.join(", ") } : null;
}

export const resourceDeployRouter = {
    deploy: organizationProcedure
        .meta(scope("resources", "deploy"))
        .meta(audit("resource.deploy", "resource", ["recreate", "force", "commit"], pulledServices))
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
                // Services that `listImageUpdates` offered a newer image under the same tag. Deploys
                // what's already deployed, and never commits.
                pull: v.optional(
                    v.pipe(v.array(v.pipe(v.string(), v.maxLength(255))), v.maxLength(100)),
                    [],
                ),
                // The failed deployment to repeat. Refused when it would ship anything else by now.
                retryOf: v.optional(v.pipe(v.string(), v.uuid())),
            }),
        )
        .handler(async ({ context: { access, db, organizationId, session }, input }) => {
            const [preview] = await deployTarget(db, organizationId, input);

            if (preview)
                assertEnvironmentAccess(
                    access,
                    preview.resource.projectId,
                    preview.resource.environmentId,
                );
            const staged = preview ? unpushedGitSource(preview.resource) : null;
            // A redeploy never commits edits; nothing can commit to a public repository either.
            const pulling = input.pull.length > 0;
            const committing = input.commit && !input.recreate && !pulling;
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

            const committed =
                preview && repo ? await committedSpec(access, preview.resource, repo) : "";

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

            const stagedChanges = () =>
                new ORPCError("CONFLICT", {
                    message: "Deploy or discard the resource's changes before pulling its image.",
                });

            // Read before the registry is asked: a deploy that finishes meanwhile may have pulled already.
            const live = preview && pulling && (await liveDeployment(db, preview.resource.id));

            if (preview && pulling) {
                if (!deploysAsIs(preview.resource)) throw stagedChanges();

                const [offered = []] = await imagePulls(
                    await projectCluster(db, preview.resource.projectId),
                    [{ ...pullCandidate(preview.resource), services: input.pull }],
                    readableLogins(await organizationLogins(db, organizationId)),
                    { fresh: true },
                ).catch((error) => {
                    if (error instanceof ORPCError) throw error;

                    throw new ORPCError("BAD_GATEWAY", {
                        message: "Couldn't check for a newer image. Try again.",
                        cause: error,
                    });
                });

                if (!input.pull.every((name) => offered.some(({ service }) => service === name)))
                    throw new ORPCError("CONFLICT", {
                        message: "It already runs the newest image of its tag.",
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

                let { recreate } = input;

                if (input.retryOf) {
                    const latest = await latestAttempt(tx, resource.id);

                    if (
                        latest?.id !== input.retryOf ||
                        latest.status !== "failed" ||
                        !shipsWhatFailed(resource, latest)
                    )
                        throw new ORPCError("CONFLICT", {
                            message:
                                "This resource changed since that deployment. Open it to review and deploy it.",
                        });

                    // Healthy containers only restart if they would have the first time.
                    recreate = latest.recreate ?? false;
                }

                if (pulling) {
                    if (!live || (await liveDeployment(tx, resource.id))?.id !== live.id)
                        throw new ORPCError("CONFLICT", {
                            message:
                                "This resource was just deployed. Check for a newer image again.",
                        });

                    if (
                        !deploysAsIs(resource) ||
                        resource.spec !== preview?.resource.spec ||
                        !(await shipsWhatRuns(tx, resource, configFiles, live))
                    )
                        throw stagedChanges();
                }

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

                if (commits) assertPublishable(access, resource, committed);

                const active = new Set(composeConfigFiles(resource.draftSpec ?? ""));

                const stagedFiles = Object.fromEntries(
                    Object.entries(resource.draftConfigFiles ?? {}).filter(([file]) =>
                        active.has(file),
                    ),
                );

                // Files shipped differently from Git are overrides; a commit replaces the branch versions.
                const overrides = commits
                    ? []
                    : Object.entries(stagedFiles)
                          .filter(
                              ([file, content]) =>
                                  configFiles[file] !== undefined && configFiles[file] !== content,
                          )
                          .map(([file]) => file);

                const baseMetadata: DeploymentMetadata = resource.gitSource
                    ? {
                          source: deploymentSource(connection?.provider ?? "generic"),
                          trigger: "manual",
                          // Sources synced before messages were recorded have none yet.
                          commit: resource.gitSource.message
                              ? {
                                    sha: resource.gitSource.revision,
                                    message: resource.gitSource.message,
                                }
                              : undefined,
                      }
                    : {
                          source: resource.type === "manifests" ? "manifests" : "docker",
                          trigger: "manual",
                      };

                const metadata: DeploymentMetadata = {
                    ...baseMetadata,
                    ...(overrides.length && { configOverrides: overrides }),
                    ...(pulling && { pull: input.pull }),
                };

                const deploymentId = await insertResourceDeployment(
                    tx,
                    resource,
                    clusterId,
                    recreate,
                    metadata,
                    // Edited files ship as edited; the push below commits them when committing.
                    { ...configFiles, ...stagedFiles },
                ).catch((error) => {
                    throw hideFileError(access, resource, error);
                });

                if (!unpushed?.connectionId || !committing) {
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

                if (
                    !repo ||
                    !session?.user ||
                    unpushed.connectionId !== expected?.connectionId ||
                    source.repositoryUrl !== expected.source.repositoryUrl ||
                    source.branch !== expected.source.branch ||
                    source.revision !== expected.source.revision
                )
                    throw new ORPCError("CONFLICT", {
                        message: "The Git source changed. Reload the resource before deploying.",
                    });

                // The watched tree vouches only for configs inside it. With one outside, the push
                // must not move onto a newer head: the configs above were read at this revision.
                const configsOutside =
                    source.watchPath !== "." &&
                    composeConfigFiles(unpushed.content).some(
                        (file) =>
                            !configFilePath(source.path, file).startsWith(`${source.watchPath}/`),
                    );

                // A rejected push rolls back the deployment, so Git and the deployed draft agree.
                const pushed = await pushGitFile(repo, {
                    path: source.path,
                    content: unpushed.content,
                    files: Object.entries(unpushed.files).map(([file, content]) => ({
                        path: configFilePath(source.path, file),
                        content,
                    })),
                    expectedRevision: forcedRevision ?? source.revision,
                    message: input.message ?? `Deploy ${resource.name} from Clowder`,
                    author: { name: session.user.name, email: session.user.email },
                    watchPath: source.watchPath,
                    expectedTree: configsOutside ? undefined : source.tree,
                });

                await tx
                    .update(resources)
                    .set({ gitSource: { ...source, ...pushed }, draftConfigFiles: null })
                    .where(eq(resources.id, resource.id));

                // The deployment ships the commit just pushed, not the one the draft started from,
                // and so does its Git snapshot, when it has one.
                await tx
                    .update(deployments)
                    .set({
                        metadata: sql`jsonb_set(${deployments.metadata} || ${JSON.stringify({
                            commit: { sha: pushed.revision, message: pushed.message },
                        })}::jsonb, '{git,revision}', ${JSON.stringify(pushed.revision)}::jsonb, false)`,
                    })
                    .where(eq(deployments.id, deploymentId));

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
        .meta(scope("resources", "write"))
        .meta(audit("resource.set_pending_delete", "resource", ["pendingDelete"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                pendingDelete: v.boolean(),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const [row] = await deployTarget(db, organizationId, input);

            if (!row) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

            assertEnvironmentAccess(access, row.resource.projectId, row.resource.environmentId);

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
        .meta(scope("resources", "write"))
        .meta(audit("resource.delete", "resource"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceIds: v.pipe(v.array(v.pipe(v.string(), v.uuid())), v.minLength(1)),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) =>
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

                for (const row of rows)
                    assertEnvironmentAccess(
                        access,
                        row.resource.projectId,
                        row.resource.environmentId,
                    );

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
