import { randomUUID } from "node:crypto";
import type { Database } from "@clowder/db";
import { cancelDeployment } from "@clowder/db/deployments";
import {
    clusters,
    deployments,
    environments,
    gitConnections,
    projects,
    resources,
    type DeploymentMetadata,
    type EnvironmentPullRequest,
    type ResourceGitSource,
} from "@clowder/db/schema/index";
import { composeConfigFiles } from "@clowder/uncloud/compose";
import { cancelDeploymentJob, queueResourceDeployment } from "@clowder/workflows/runtime";
import {
    and,
    asc,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    notExists,
    notInArray,
    sql,
} from "drizzle-orm";

import { composeResourceTypes } from "../databases";
import { removeAllResources } from "../environments";
import {
    deploymentSource,
    insertResourceDeployment,
    readComposeConfigFiles,
} from "../resources/deployment";
import { getBoundGitRepository, getGitForgeAccount } from "../routers/connections";
import { pullFromParent, withoutPreviews } from "../routers/environments";
import { readGitSources } from "./index";
import {
    commentOnGitPullRequest,
    isGitPullRequestOver,
    listGitPullRequestFiles,
    listGitPullRequests,
    type AccountInput,
    type GitPullRequest,
} from "./provider";

type Trigger = DeploymentMetadata["trigger"];

type Scope = { organizationId: string; clusterId: string; projectId: string };

/** A repository some environment's previews follow. */
type Source = Scope & {
    connectionId: string;
    repositoryUrl: string;
    /** The environment pull requests get a fork of. */
    environmentId: string;
    enabledAt: Date | null;
};

type Preview = Scope & { id: string; pullRequest: EnvironmentPullRequest };

/**
 * Makes previews match the open pull requests labelled `preview`: creates missing ones, deletes
 * those whose pull request closed or lost the label, and keeps each one's comment current. Every step starts from what is stored, so a
 * run that stops halfway is picked up by the next.
 */
export async function syncPreviews(db: Database, signal: AbortSignal, connectionId?: string) {
    const deadline = Date.now() + 2 * 60_000;
    const sources = await enabledSources(db, connectionId);
    const previews = await listPreviews(db, connectionId);

    const repositories = new Map(
        [
            ...sources,
            ...previews.map(({ organizationId, pullRequest }) => ({
                organizationId,
                ...pullRequest,
            })),
        ].map((entry) => [JSON.stringify([entry.connectionId, entry.repositoryUrl]), entry]),
    );

    const trigger = connectionId ? "webhook" : "poll";

    // Shuffled, so repositories a slow host keeps from their turn get one in a later run.
    const turns = [...repositories.values()]
        .map((repository) => ({ repository, order: Math.random() }))
        .toSorted((a, b) => a.order - b.order);

    for (const { repository } of turns) {
        if (Date.now() > deadline) return;

        const { organizationId, connectionId, repositoryUrl } = repository;

        const follows = (entry: { connectionId: string; repositoryUrl: string }) =>
            entry.connectionId === connectionId && entry.repositoryUrl === repositoryUrl;

        await attempt(signal, `Syncing previews of ${repositoryUrl}`, async () => {
            const account = await getGitForgeAccount(db, organizationId, connectionId);

            if (!account) return;

            const open = await listGitPullRequests(account, repositoryUrl);

            for (const preview of previews.filter((entry) => follows(entry.pullRequest)))
                await attempt(signal, `Deleting preview ${preview.id}`, async () => {
                    const { number } = preview.pullRequest;

                    // Asked about by number too: a short list must never delete a preview.
                    if (
                        !open.some((pull) => pull.number === number) &&
                        (await isGitPullRequestOver(account, repositoryUrl, number))
                    )
                        await deletePreview(db, account, preview);
                });

            for (const source of sources.filter(follows))
                for (const pull of open)
                    await attempt(signal, `Creating a preview of #${pull.number}`, () =>
                        createPreview(db, account, source, pull),
                    );

            for (const preview of await listPreviews(db, connectionId)) {
                if (!follows(preview.pullRequest)) continue;

                await deployNewResources(db, signal, preview, trigger);
                await attempt(signal, `Commenting on #${preview.pullRequest.number}`, () =>
                    updateComment(db, account, preview),
                );
            }
        });
    }
}

/** Runs one step; a failed one must not stop the others, and the next run retries it. */
async function attempt(signal: AbortSignal, step: string, run: () => Promise<void>) {
    signal.throwIfAborted();

    try {
        await run();
    } catch (error) {
        signal.throwIfAborted();
        console.error(`${step} failed:`, error);
    }
}

async function enabledSources(db: Database, connectionId?: string): Promise<Source[]> {
    return db
        .selectDistinct({
            organizationId: clusters.organizationId,
            clusterId: projects.clusterId,
            projectId: projects.id,
            environmentId: resources.environmentId,
            enabledAt: projects.previewsEnabledAt,
            connectionId: gitConnections.id,
            repositoryUrl: sql<string>`${resources.gitSource}->>'repositoryUrl'`,
        })
        .from(projects)
        .innerJoin(clusters, eq(clusters.id, projects.clusterId))
        .innerJoin(resources, eq(resources.environmentId, projects.previewEnvironmentId))
        .innerJoin(gitConnections, eq(gitConnections.id, resources.gitConnectionId))
        .where(
            and(
                connectionId ? eq(gitConnections.id, connectionId) : undefined,
                notInArray(gitConnections.provider, withoutPreviews),
                eq(resources.pendingDelete, false),
            ),
        );
}

async function listPreviews(db: Database, connectionId?: string): Promise<Preview[]> {
    const rows = await db
        .select({
            id: environments.id,
            pullRequest: environments.pullRequest,
            organizationId: clusters.organizationId,
            clusterId: projects.clusterId,
            projectId: projects.id,
        })
        .from(environments)
        .innerJoin(projects, eq(projects.id, environments.projectId))
        .innerJoin(clusters, eq(clusters.id, projects.clusterId))
        .where(
            and(
                isNotNull(environments.pullRequest),
                connectionId
                    ? sql`${environments.pullRequest}->>'connectionId' = ${connectionId}`
                    : undefined,
            ),
        );

    return rows.map((row) => ({ ...row, pullRequest: row.pullRequest! }));
}

/** `shop-pr-12` for a pull request of `acme/shop.git`. */
function previewName(repositoryUrl: string, number: string) {
    const repository = (repositoryUrl.split("/").at(-1) ?? "")
        .replace(/\.git$/u, "")
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/gu, "-")
        .slice(0, 30)
        .replaceAll(/^-+|-+$/gu, "");

    return `${repository || "repo"}-pr-${number}`;
}

const ofPullRequest = (projectId: string, repositoryUrl: string, number: string) =>
    and(
        eq(environments.projectId, projectId),
        sql`${environments.pullRequest}->>'repositoryUrl' = ${repositoryUrl}`,
        sql`${environments.pullRequest}->>'number' = ${number}`,
    );

const affects = (file: string, { path, watchPath }: ResourceGitSource) =>
    file === path || watchPath === "." || file.startsWith(`${watchPath}/`);

/** Forks the source's environment, with the resources the pull request targets on its branch. */
async function createPreview(
    db: Database,
    account: AccountInput,
    source: Source,
    pull: GitPullRequest,
) {
    const { projectId, repositoryUrl, connectionId, enabledAt } = source;

    if (!enabledAt || !pull.updatedAt || pull.updatedAt < enabledAt) return;

    const existing = ofPullRequest(projectId, repositoryUrl, pull.number);

    if ((await db.select({ id: environments.id }).from(environments).where(existing)).length)
        return;

    const targeted = (
        await db
            .select()
            .from(resources)
            .where(
                and(
                    eq(resources.environmentId, source.environmentId),
                    inArray(resources.type, composeResourceTypes),
                    eq(resources.pendingDelete, false),
                    sql`${resources.gitSource}->>'repositoryUrl' = ${repositoryUrl}`,
                    sql`${resources.gitSource}->>'branch' = ${pull.base}`,
                ),
            )
    ).flatMap(({ id, gitSource }) => (gitSource ? [{ id, gitSource }] : []));

    if (!targeted.length) return;

    const changed = await listGitPullRequestFiles(account, repositoryUrl, pull.number);

    // Like a push, which only deploys what it changes: one that touches none gets no preview.
    if (!targeted.some(({ gitSource }) => changed.some((file) => affects(file, gitSource)))) return;

    const repo = await getBoundGitRepository(
        db,
        source.organizationId,
        connectionId,
        repositoryUrl,
        pull.branch,
    );

    const files = await readGitSources(
        repo,
        targeted.map(({ gitSource }) => ({
            path: gitSource.app ? null : gitSource.path,
            watchPath: gitSource.watchPath,
        })),
    );

    await db.transaction(async (tx) => {
        // The project's lock for creating environments. Another run may have been first.
        await tx
            .select({ id: environments.id })
            .from(environments)
            .where(eq(environments.id, projectId))
            .for("update");

        const name = previewName(repositoryUrl, pull.number);

        const [created] = await tx.select().from(environments).where(existing);

        if (created) return;

        const [taken] = await tx
            .select({ id: environments.id })
            .from(environments)
            .where(and(eq(environments.projectId, projectId), eq(environments.name, name)));

        const id = randomUUID();

        await tx.insert(environments).values({
            id,
            projectId,
            name: taken ? `${name}-${id.slice(0, 4)}` : name,
            parentId: source.environmentId,
            pullRequest: { connectionId, repositoryUrl, number: pull.number },
        });

        await pullFromParent(
            tx,
            { id, projectId, clusterId: source.clusterId },
            source.environmentId,
        );

        // A copy whose pinned volume names were dropped loses its Git source, which its builds and
        // config files need here. It gets the file as written along with it, so a deploy has
        // nothing to commit to the original's branch; `previewCompose` drops the names.
        const parents = await tx
            .select()
            .from(resources)
            .where(
                and(
                    eq(resources.environmentId, source.environmentId),
                    inArray(resources.type, composeResourceTypes),
                    isNotNull(resources.gitSource),
                ),
            );

        for (const { id: forkedFromId, gitSource, ...parent } of parents)
            await tx
                .update(resources)
                .set({
                    draftSpec: parent.draftSpec ?? parent.spec,
                    gitConnectionId: parent.gitConnectionId,
                    gitSource: gitSource && { ...gitSource, autoDeploy: false },
                    draftConfigFiles: parent.draftConfigFiles,
                })
                .where(
                    and(
                        eq(resources.environmentId, id),
                        eq(resources.forkedFromId, forkedFromId),
                        isNull(resources.gitSource),
                    ),
                );

        for (const [index, { id: forkedFromId, gitSource }] of targeted.entries()) {
            const file = files[index]!;

            await tx
                .update(resources)
                .set(
                    file instanceof Error
                        ? // The branch doesn't have its file, so there is nothing to run. Without a
                          // revision the watcher keeps looking, and deploys it if it comes back.
                          {
                              gitConnectionId: connectionId,
                              gitSource: {
                                  ...gitSource,
                                  branch: repo.branch,
                                  revision: "",
                                  message: "",
                                  blob: "",
                                  tree: "",
                                  autoDeploy: true,
                              },
                          }
                        : {
                              // An app source's Compose file is Clowder's, not the branch's.
                              ...(!gitSource.app && {
                                  draftSpec: file.content,
                                  draftConfigFiles: null,
                              }),
                              gitConnectionId: connectionId,
                              gitSource: {
                                  ...gitSource,
                                  branch: repo.branch,
                                  revision: file.revision,
                                  message: file.message,
                                  blob: file.blob,
                                  tree: file.tree,
                                  // Later pushes deploy like any other resource's.
                                  autoDeploy: true,
                              },
                          },
                )
                .where(
                    and(eq(resources.environmentId, id), eq(resources.forkedFromId, forkedFromId)),
                );
        }
    });
}

/** Deploys what the preview never has; later deploys come from pushes and the dashboard. */
async function deployNewResources(
    db: Database,
    signal: AbortSignal,
    preview: Preview,
    trigger: Trigger,
) {
    const rows = await db
        .select({ resource: resources, provider: gitConnections.provider })
        .from(resources)
        .leftJoin(gitConnections, eq(gitConnections.id, resources.gitConnectionId))
        .where(
            and(
                eq(resources.environmentId, preview.id),
                inArray(resources.type, composeResourceTypes),
                eq(resources.pendingDelete, false),
                // Not in the branch; see `createPreview`.
                sql`${resources.gitSource}->>'revision' is distinct from ''`,
                notExists(
                    db
                        .select({ id: deployments.id })
                        .from(deployments)
                        .where(eq(deployments.resourceId, resources.id)),
                ),
            ),
        )
        .orderBy(asc(resources.createdAt));

    for (const { resource, provider } of rows)
        await attempt(signal, `Deploying preview resource ${resource.id}`, async () => {
            const { gitSource } = resource;
            const spec = resource.draftSpec ?? "";

            const configFiles =
                gitSource && composeConfigFiles(spec).length
                    ? await readComposeConfigFiles(
                          await getBoundGitRepository(
                              db,
                              preview.organizationId,
                              resource.gitConnectionId,
                              gitSource.repositoryUrl,
                              gitSource.branch,
                          ),
                          gitSource,
                          spec,
                      )
                    : {};

            const deploymentId = await db.transaction(async (tx) => {
                const [locked] = await tx
                    .select()
                    .from(resources)
                    .where(eq(resources.id, resource.id))
                    .for("update");

                const [deployed] = await tx
                    .select({ id: deployments.id })
                    .from(deployments)
                    .where(eq(deployments.resourceId, resource.id))
                    .limit(1);

                // Deployed, edited or deleted meanwhile; the next run sees what's left to do.
                if (!locked || deployed || locked.draftSpec !== resource.draftSpec) return null;

                const overrides = Object.entries(locked.draftConfigFiles ?? {}).flatMap(
                    ([file, content]) =>
                        configFiles[file] === undefined || configFiles[file] === content
                            ? []
                            : [file],
                );

                return insertResourceDeployment(
                    tx,
                    locked,
                    preview.clusterId,
                    false,
                    gitSource
                        ? {
                              ...(overrides.length && { configOverrides: overrides }),
                              source: deploymentSource(provider ?? "generic"),
                              trigger,
                              commit: { sha: gitSource.revision, message: gitSource.message },
                          }
                        : { source: "docker", trigger },
                    { ...configFiles, ...locked.draftConfigFiles },
                );
            });

            // The deployment row is the durable outbox if enqueue is temporarily unavailable.
            if (deploymentId) await queueResourceDeployment(deploymentId).catch(() => {});
        });
}

/** Removes the preview's services and volumes from the cluster, then the environment. */
async function deletePreview(db: Database, account: AccountInput, preview: Preview) {
    const active = await db
        .select({ id: deployments.id, jobId: deployments.jobId })
        .from(deployments)
        .innerJoin(resources, eq(resources.id, deployments.resourceId))
        .where(
            and(
                eq(resources.environmentId, preview.id),
                eq(deployments.name, "DeployResource"),
                inArray(deployments.status, ["queued", "running"]),
            ),
        );

    // One that's still stopping makes the removal below refuse, and the next run try again.
    for (const { id, jobId } of active)
        if (await cancelDeployment(db, id)) await cancelDeploymentJob(jobId, "DeployResource");

    const deleted = await db.transaction(async (tx) => {
        const [locked] = await tx
            .select({ id: environments.id })
            .from(environments)
            .where(eq(environments.id, preview.id))
            .for("update");

        if (!locked) return false;

        await removeAllResources(
            tx,
            preview.clusterId,
            eq(resources.environmentId, preview.id),
            true,
        );
        await tx.delete(environments).where(eq(environments.id, preview.id));

        return true;
    });

    // shortcut: the preview is gone, so a comment that fails here isn't retried; keep the row until
    // it's posted if stale comments become a problem.
    if (deleted)
        await comment(
            account,
            preview,
            `${heading}\n\nDeleted, since this pull request was closed or lost its \`preview\` label.`,
        );
}

const heading = "### Preview deployments";

// Keyed by project, so a preview created again takes over the old one's comment.
const comment = (account: AccountInput, { projectId, pullRequest }: Preview, body: string) =>
    commentOnGitPullRequest(
        account,
        pullRequest.repositoryUrl,
        pullRequest.number,
        `clowder-previews-${projectId}`,
        body,
    );

const statusLabels = {
    queued: "Queued",
    running: "Deploying",
    ready: "Ready",
    failed: "Failed",
    cancelled: "Cancelled",
};

const statusLabel = (status: string) =>
    Object.entries(statusLabels).find(([key]) => key === status)?.[1] ?? status;

// Resource names are free text, so they can't end a table cell, add markup or mention anyone.
const cell = (text: string) =>
    text
        .replaceAll(/\s+/gu, " ")
        .replaceAll(/[^\p{L}\p{N} ._-]/gu, (char) => `&#${char.codePointAt(0)};`);

type CommentRow = { name: string; status?: string; updatedAt?: Date; urls: string[] };

/** The pull request comment: each resource with its state and where it's served. */
export function previewComment(rows: CommentRow[]) {
    return [
        heading,
        "",
        "| Resource | Status | Preview | Updated (UTC) |",
        "| --- | --- | --- | --- |",
        ...rows.map(({ name, status, updatedAt, urls }) => {
            const links = urls.map((url) => `[${new URL(url).host}](${url})`).join("<br>");
            const updated = updatedAt?.toISOString().slice(0, 16).replace("T", " ");

            return `| ${cell(name)} | ${status ? statusLabel(status) : "Not deployed"} | ${links || "-"} | ${updated ?? "-"} |`;
        }),
    ].join("\n");
}

async function updateComment(db: Database, account: AccountInput, preview: Preview) {
    const inPreview = and(
        eq(resources.environmentId, preview.id),
        inArray(resources.type, composeResourceTypes),
        eq(resources.pendingDelete, false),
    );

    const rows = await db
        .select({ id: resources.id, name: resources.name })
        .from(resources)
        .where(inPreview)
        .orderBy(asc(resources.createdAt), asc(resources.name));

    const history = await db
        .select({
            resourceId: deployments.resourceId,
            status: deployments.status,
            metadata: deployments.metadata,
            createdAt: deployments.createdAt,
            finishedAt: deployments.finishedAt,
        })
        .from(deployments)
        .innerJoin(resources, eq(resources.id, deployments.resourceId))
        .where(and(inPreview, eq(deployments.name, "DeployResource")))
        .orderBy(desc(deployments.createdAt));

    const body = previewComment(
        rows.map(({ id, name }) => {
            const own = history.filter((deployment) => deployment.resourceId === id);
            const [latest] = own;

            return {
                name,
                status: latest?.status,
                updatedAt: latest?.finishedAt ?? latest?.createdAt,
                // While a push deploys, or if it fails, the version before it keeps running.
                urls: own.find(({ status }) => status === "ready")?.metadata?.urls ?? [],
            };
        }),
    );

    await db.transaction(async (tx) => {
        // Held while posting, so two runs at once don't both post a first comment.
        const [locked] = await tx
            .select({ pullRequest: environments.pullRequest })
            .from(environments)
            .where(eq(environments.id, preview.id))
            .for("update", { skipLocked: true });

        if (!locked?.pullRequest || locked.pullRequest.comment === body) return;

        await comment(account, preview, body);
        await tx
            .update(environments)
            .set({ pullRequest: { ...locked.pullRequest, comment: body } })
            .where(eq(environments.id, preview.id));
    });
}
