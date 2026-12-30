import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { openAdvisoryLock } from "@clowder/db/advisory-lock";
import {
    clusters,
    deployments,
    gitConnections,
    projects,
    resources,
    type DeploymentMetadata,
    type ResourceGitSource,
} from "@clowder/db/schema/index";
import { queueResourceDeployment } from "@clowder/workflows/runtime";
import { composeConfigFiles } from "@clowder/uncloud/compose";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import {
    composePath,
    type GitFileSnapshot,
    readGitFileResults,
    readGitFiles,
    readGitHead,
    readGitSources,
} from "./index";
import { syncPreviews } from "./previews";
import {
    configFilePath,
    deploymentSource,
    insertResourceDeployment,
    readComposeConfigFiles,
} from "../resources/deployment";
import { getBoundGitRepository } from "../routers/connections";

type Watched = {
    resource: typeof resources.$inferSelect;
    organizationId: string;
    clusterId: string;
    // Null for a public repository.
    provider: (typeof gitConnections.$inferSelect)["provider"] | null;
};

const GROUP_CONCURRENCY = 4;

// Of the job's 5 minutes: no group starts after this, which leaves a minute for those in flight
// and two for syncPreviews.
const GROUP_BUDGET_MS = 2 * 60_000;

export const GIT_POLL_LOCK = "clowder:git-poll";

// Runs once per WatchGitSources job: every minute for all sources (public repositories included,
// which have no webhooks), and right after a push
// webhook for that connection only. For every resource with auto-deploy on, it checks the branch
// head and, when a push changed the watched directory, pulls the Compose file and deploys it.
// Throwing fails this run only; the next one runs regardless.
export async function watchGitSources(db: Database, signal: AbortSignal, connectionId?: string) {
    if (connectionId) return checkGitSources(db, signal, connectionId);

    // One poll at a time: a slow Git host would otherwise queue polls faster than they finish,
    // and pushes wait in the same queue.
    const lock = await openAdvisoryLock(db, GIT_POLL_LOCK);

    try {
        if (await lock.tryAcquire()) await checkGitSources(db, signal);
    } finally {
        await lock.release();
    }
}

async function checkGitSources(db: Database, signal: AbortSignal, connectionId?: string) {
    const watched = await db
        .select({
            resource: resources,
            organizationId: clusters.organizationId,
            clusterId: projects.clusterId,
            provider: gitConnections.provider,
        })
        .from(resources)
        .leftJoin(gitConnections, eq(resources.gitConnectionId, gitConnections.id))
        .innerJoin(projects, eq(resources.projectId, projects.id))
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(
            and(
                connectionId ? eq(resources.gitConnectionId, connectionId) : undefined,
                sql`(${resources.gitSource}->>'autoDeploy')::boolean is true`,
                // A resource staged for deletion must not be redeployed behind the user's back.
                eq(resources.pendingDelete, false),
                sql`${projects.isInternal} is not true`,
            ),
        );

    // Resources on the same branch share one head check and one fetch, so a monorepo with many
    // Compose files costs the same as one.
    const groups = Map.groupBy(watched, ({ resource }) =>
        JSON.stringify([
            resource.gitConnectionId,
            resource.gitSource!.repositoryUrl,
            resource.gitSource!.branch,
        ]),
    );

    // Shuffled, so repositories a slow host keeps from their turn get one in a later run.
    const turns = [...groups]
        .map((entry) => ({ entry, order: Math.random() }))
        .toSorted((a, b) => a.order - b.order);

    const deadline = Date.now() + GROUP_BUDGET_MS;
    let next = 0;

    // A worker never rejects, so on abort the job still waits for every group in flight.
    const worker = async () => {
        while (next < turns.length && !signal.aborted && Date.now() < deadline) {
            const [groupKey, group] = turns[next++]!.entry;

            try {
                await syncGroup(db, groupKey, group, connectionId ? "webhook" : "poll", signal);
            } catch (error) {
                // One unreachable repository must not stop the others; the next run retries it.
                if (!signal.aborted) console.error("Watching Git failed:", error);
            }
        }
    };

    await Promise.all(Array.from({ length: GROUP_CONCURRENCY }, worker));
    signal.throwIfAborted();

    // Last and on a budget: a Git host that hangs must not hold up pushes.
    await syncPreviews(db, signal, connectionId);
}

async function syncGroup(
    db: Database,
    groupKey: string,
    group: Watched[],
    trigger: "webhook" | "poll",
    signal: AbortSignal,
) {
    const { resource, organizationId } = group[0]!;
    const source = resource.gitSource!;

    const repo = await getBoundGitRepository(
        db,
        organizationId,
        resource.gitConnectionId!,
        source.repositoryUrl,
        source.branch,
    );

    const head = await readGitHead(repo);
    const behind = group.filter((item) => item.resource.gitSource!.revision !== head);

    if (behind.length === 0) return;

    // An app source has no Compose file in Git, only a directory to watch.
    const files = await readGitSources(
        repo,
        behind.map(({ resource }) => ({
            path: resource.gitSource!.app ? null : resource.gitSource!.path,
            watchPath: resource.gitSource!.watchPath,
        })),
    );

    const changedCompose = ({ resource }: Watched, file: GitFileSnapshot) => {
        const { app, blob, tree } = resource.gitSource!;

        if (file.blob === blob && file.tree === tree) return null;

        return app ? (resource.draftSpec ?? "") : file.content;
    };

    const configPaths = new Set(
        behind.flatMap((item, index) => {
            const file = files[index]!;

            if (file instanceof Error) return [];

            const compose = changedCompose(item, file);

            if (compose === null) return [];

            try {
                return composeConfigFiles(compose).map((configFile) =>
                    configFilePath(composePath(item.resource.gitSource!), configFile),
                );
            } catch {
                // readComposeConfigFiles throws the same for this resource below.
                return [];
            }
        }),
    );

    // One fetch for every resource's config files: all sources were read at the same commit.
    const fetched = configPaths.size
        ? readGitFileResults(
              repo,
              [...configPaths],
              files.find((file): file is GitFileSnapshot => !(file instanceof Error))?.revision,
          )
        : Promise.resolve(new Map<string, string | Error>());

    const readFetched: typeof readGitFiles = async (_repo, paths) => {
        const results = await fetched;

        return Object.fromEntries(
            paths.map((path) => {
                const content = results.get(path)!;

                if (content instanceof Error) throw content;

                return [path, content];
            }),
        );
    };

    // Read relative config files outside the DB transaction so Git I/O never holds locks.
    const prepared = await Promise.all(
        behind.map(async (item, index) => {
            const file = files[index]!;

            if (file instanceof Error) return { item, file, configFiles: null, error: file };

            const compose = changedCompose(item, file);
            let configFiles: Record<string, string> | null = {};

            if (compose !== null) {
                try {
                    configFiles = await readComposeConfigFiles(
                        repo,
                        { ...item.resource.gitSource!, revision: file.revision },
                        compose,
                        undefined,
                        readFetched,
                    );
                } catch (error) {
                    if (error instanceof ORPCError && error.code === "BAD_REQUEST") {
                        configFiles = null;
                    } else {
                        return { item, file, configFiles: null, error };
                    }
                }
            }

            return { item, file, configFiles, error: null };
        }),
    );

    signal.throwIfAborted();

    const deploymentIds = await db.transaction(async (tx) => {
        // Serialize overlapping polls and webhooks for the same repository branch so staged
        // monorepo drafts and gitSource revisions commit atomically from one consistent snapshot.
        await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stoat:git-watch:${groupKey}`}, 0))`,
        );

        // Lock all involved resource rows in ascending ID order before either pass so concurrent
        // batch deletes (which lock by ascending ID) cannot deadlock with this sync.
        const lockedRows = await tx
            .select()
            .from(resources)
            .where(
                inArray(
                    resources.id,
                    prepared.map(({ item }) => item.resource.id),
                ),
            )
            .orderBy(asc(resources.id))
            .for("update");

        const lockedById = new Map(lockedRows.map((row) => [row.id, row]));

        // Pass 1: when multiple resources in the same monorepo commit changed, stage updated
        // specs for idle non-app resources inside this transaction before queueing deployments,
        // so cross-resource {{ id.KEY }} references resolve regardless of iteration order.
        if (prepared.length > 1) {
            for (const entry of prepared) {
                if (entry.error || entry.file instanceof Error) continue;

                const { item, file } = entry;
                const itemSource = item.resource.gitSource!;
                const changed = file.blob !== itemSource.blob || file.tree !== itemSource.tree;

                if (!changed || itemSource.app) continue;

                const locked = lockedById.get(item.resource.id);

                if (
                    !locked?.gitSource?.autoDeploy ||
                    locked.pendingDelete ||
                    locked.gitConnectionId !== item.resource.gitConnectionId ||
                    !sameSource(locked.gitSource, itemSource)
                )
                    continue;

                const [active] = await tx
                    .select({ id: deployments.id })
                    .from(deployments)
                    .where(
                        and(
                            eq(deployments.resourceId, item.resource.id),
                            inArray(deployments.status, ["queued", "running"]),
                        ),
                    )
                    .limit(1);

                if (active) continue;

                await tx
                    .update(resources)
                    .set({ draftSpec: file.content, draftConfigFiles: null })
                    .where(eq(resources.id, item.resource.id));
            }
        }

        const queued: string[] = [];

        for (const entry of prepared) {
            const { file } = entry;

            if (entry.error || file instanceof Error) {
                console.error(
                    `Watching Git for resource ${entry.item.resource.id} failed:`,
                    entry.error ?? file,
                );
                continue;
            }

            try {
                const deploymentId = await tx.transaction((subTx) =>
                    syncResourceInTx(subTx, entry.item, file, entry.configFiles, trigger),
                );

                if (deploymentId) queued.push(deploymentId);
            } catch (error) {
                console.error(`Watching Git for resource ${entry.item.resource.id} failed:`, error);
            }
        }

        return queued;
    });

    // The deployment row is the durable outbox if enqueue is temporarily unavailable.
    for (const deploymentId of deploymentIds)
        await queueResourceDeployment(deploymentId).catch(() => {});
}

async function syncResourceInTx(
    tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
    { resource, clusterId, provider }: Watched,
    file: GitFileSnapshot,
    configFiles: Record<string, string> | null,
    trigger: "webhook" | "poll",
): Promise<string | null> {
    const { gitConnectionId: connectionId, gitSource: source } = resource;

    if (!source) return null;

    const changed = file.blob !== source.blob || file.tree !== source.tree;

    const [locked] = await tx
        .select()
        .from(resources)
        .where(eq(resources.id, resource.id))
        .for("update");

    // Skip when the source changed meanwhile. Uncommitted edits (overrides) don't hold it back:
    // a push that changed the watched files replaces them below.
    if (
        !locked?.gitSource?.autoDeploy ||
        // Staged for deletion after the watch query above picked it up.
        locked.pendingDelete ||
        locked.gitConnectionId !== connectionId ||
        !sameSource(locked.gitSource, source)
    )
        return null;

    const gitSource = {
        ...locked.gitSource,
        revision: file.revision,
        message: file.message,
        blob: file.blob,
        tree: file.tree,
    };

    if (!changed) {
        await tx.update(resources).set({ gitSource }).where(eq(resources.id, resource.id));

        return null;
    }

    const [pulled] = await tx
        .update(resources)
        // An app source's Compose file and config edits are Clowder's; only its commit moves.
        .set(
            source.app
                ? { gitSource }
                : { draftSpec: file.content, draftConfigFiles: null, gitSource },
        )
        .where(eq(resources.id, resource.id))
        .returning();

    // Like an invalid Compose file below: a config file that cannot be read stays undeployed.
    if (!configFiles) return null;

    try {
        const shippedConfigFiles = source.app
            ? { ...configFiles, ...locked.draftConfigFiles }
            : configFiles;

        const metadata: DeploymentMetadata = {
            source: deploymentSource(provider ?? "generic"),
            trigger,
            commit: { sha: file.revision, message: file.message },
        };

        if (source.app) {
            const overrides = Object.entries(locked.draftConfigFiles ?? {})
                .filter(([configFile, content]) => configFiles[configFile] !== content)
                .map(([configFile]) => configFile);

            if (overrides.length > 0) metadata.configOverrides = overrides;
        }

        return await insertResourceDeployment(
            tx,
            pulled!,
            clusterId,
            false,
            metadata,
            shippedConfigFiles,
        );
    } catch (error) {
        // An invalid Compose file stays pulled but undeployed, like a manual pull would.
        // Anything else (such as an active deployment) rolls back, so the next run retries.
        if (error instanceof ORPCError && error.code === "BAD_REQUEST") return null;
        throw error;
    }
}

function sameSource(left: ResourceGitSource, right: ResourceGitSource) {
    return (
        left.repositoryUrl === right.repositoryUrl &&
        left.branch === right.branch &&
        left.path === right.path &&
        left.watchPath === right.watchPath &&
        left.revision === right.revision
    );
}
