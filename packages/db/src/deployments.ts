import { and, asc, desc, eq, getTableColumns, gt, inArray, ne, sql, type SQL } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { watchChannel } from "./channel";
import type { Database } from "./index";
import {
    type ClusterInitializationConfiguration,
    deploymentLogs,
    deployments,
    type DeploymentStatus,
    environments,
    projects,
    resources,
} from "./schema";

export type Deployment = typeof deployments.$inferSelect;

export type DeploymentLog = typeof deploymentLogs.$inferSelect;

/** A failure whose message is shown as is; whoever throws it has already logged it. */
export class DeploymentError extends Error {}

export type DeploymentLogLevel = "info" | "debug" | "error";

export type DeploymentLogger = (
    text: string,
    level: DeploymentLogLevel,
    event: string,
) => Promise<void>;

/** What a `DeployResource` attempt hands the cluster-specific deploy, e.g. Uncloud's. */
export type DeploymentAttempt = {
    deploymentId: string;
    clusterId: string;
    resourceId: string;
    /** The source being deployed, e.g. Compose for Uncloud. */
    spec: string;
    signal: AbortSignal;
    log: (text: string, level?: DeploymentLogLevel, event?: string) => Promise<void>;
    /** Names the current step for the failure message, without logging it. */
    setStep: (step: string) => void;
    /**
     * Waits for cluster advisory locks on these keys, exclusive unless `shared`; they are held
     * until the attempt ends.
     */
    acquire: (keys: string[], shared?: boolean) => Promise<void>;
    setProgress: (percent: number) => Promise<void>;
};

const MAX_LOGS = 2000;

const RETENTION_DAYS = 90;

// One batch per hourly health check: a trigger runs for every deleted deployment and log line.
const EXPIRY_BATCH_SIZE = 100;

// Builds whose images stay on the machines, so going back to one is quick; their rows stay too.
export const KEPT_DEPLOYMENTS = 3;

/** Newest first, as the indexes on `created_at` are sorted: a plain `desc()` means nulls first, which none match. */
export const newestDeploymentFirst = sql`${deployments.createdAt} desc nulls last`;

/** Sorts a resource's ready deployments, the one it runs first. `deployments_resource_ready_idx` matches it. */
export const liveDeploymentFirst = [
    sql`${deployments.finishedAt} desc nulls last`,
    newestDeploymentFirst,
];

export async function createDeployment(
    db: Pick<Database, "insert">,
    input: {
        clusterId: string;
        name: string;
        jobId: string;
        resourceId?: string | null;
        spec?: string | null;
        configuration?: ClusterInitializationConfiguration | null;
    },
) {
    const [row] = await db
        .insert(deployments)
        .values({
            id: randomUUID(),
            clusterId: input.clusterId,
            name: input.name,
            status: "queued",
            jobId: input.jobId,
            resourceId: input.resourceId ?? null,
            spec: input.spec ?? null,
            configuration: input.configuration ?? null,
        })
        .returning();

    return row!;
}

export async function getDeploymentByJobId(db: Database, jobId: string) {
    const [row] = await db.select().from(deployments).where(eq(deployments.jobId, jobId)).limit(1);

    return row ?? null;
}

export async function setDeploymentStatus(
    db: Database,
    id: string,
    status: DeploymentStatus,
    error: string | null = null,
) {
    await db
        .update(deployments)
        .set({
            status,
            error,
            ...(status === "ready" || status === "failed" || status === "cancelled"
                ? { finishedAt: new Date() }
                : { finishedAt: null }),
        })
        .where(and(eq(deployments.id, id), ne(deployments.status, "cancelled")));
}

/** Atomically mark an active deployment cancelled. Returns null when it already settled. */
export async function cancelDeployment(db: Database, id: string) {
    const [row] = await db
        .update(deployments)
        .set({
            status: "cancelled",
            error: "Cancelled by user.",
            finishedAt: new Date(),
        })
        .where(and(eq(deployments.id, id), inArray(deployments.status, ["queued", "running"])))
        .returning();

    return row ?? null;
}

/** Delete a settled deployment (logs cascade). Returns null while it is still active. */
export async function deleteSettledDeployment(db: Database, id: string) {
    const [row] = await db
        .delete(deployments)
        .where(
            and(
                eq(deployments.id, id),
                inArray(deployments.status, ["ready", "failed", "cancelled"]),
            ),
        )
        .returning({ id: deployments.id });

    return row ?? null;
}

/**
 * Deletes a batch of settled resource deployments older than the retention, oldest first; their
 * logs and inputs cascade. Kept however old, per resource: the newest of each status (by creation,
 * and by finish either way NULLs sort, so whatever a reader takes for the live one survives), the
 * newest builds (image pruning and removal), and failed or cancelled attempts that reached the
 * cluster (removal reads their services). Previews keep everything: removing one reads all of it.
 */
export async function deleteExpiredDeployments(db: Database, limit = EXPIRY_BATCH_SIZE) {
    const newest = sql`partition by ${deployments.resourceId}, ${deployments.status}`;

    await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '60s'`);
        await tx.execute(sql`
            delete from ${deployments} where ${deployments.id} in (
                select id from (
                    select ${deployments.id}, ${deployments.status} as status,
                        ${deployments.progress} as progress,
                        ${deployments.buildSpec} is not null as built,
                        coalesce(${deployments.finishedAt}, ${deployments.createdAt}) as settled_at,
                        rank() over (${newest} order by ${deployments.createdAt} desc) as by_created,
                        rank() over (${newest} order by ${deployments.finishedAt} desc nulls last, ${deployments.createdAt} desc) as by_finished,
                        rank() over (${newest} order by ${deployments.finishedAt} desc nulls first, ${deployments.createdAt} desc) as by_finished_nulls_first,
                        rank() over (${newest}, ${deployments.buildSpec} is not null order by ${deployments.createdAt} desc) as by_build
                    from ${deployments}
                    inner join ${resources} on ${resources.id} = ${deployments.resourceId}
                    inner join ${environments} on ${environments.id} = ${resources.environmentId}
                    where ${deployments.name} = 'DeployResource' and ${environments.pullRequest} is null
                ) as ranked
                where status in ('ready', 'failed', 'cancelled')
                    and settled_at < now() - make_interval(days => ${RETENTION_DAYS})
                    and by_created > 1 and by_finished > 1 and by_finished_nulls_first > 1
                    and not (built and by_build <= ${KEPT_DEPLOYMENTS})
                    and not (status <> 'ready' and (progress > 0 or exists (
                        -- The log viewer finds the services of attempts by this line.
                        select 1 from ${deploymentLogs} where ${deploymentLogs.deploymentId} = ranked.id
                            and ${deploymentLogs.text} = 'Deploying Compose to the cluster.'
                    )))
                order by settled_at
                limit ${limit}
            )
        `);
    });
}

export type DeploymentLogEntry = {
    text: string;
    metadata?: DeploymentLog["metadata"];
};

/** Postgres refuses text with a zero byte, which would lose the whole batch. */
function logLine(text: string) {
    return text.replaceAll("\0", "").trim();
}

export async function appendDeploymentLog(
    db: Database,
    deploymentId: string,
    text: string,
    metadata: DeploymentLog["metadata"] = {},
) {
    const line = logLine(text);

    if (!line) return;
    await db.insert(deploymentLogs).values({ deploymentId, text: line, metadata });
}

export async function appendDeploymentLogs(
    db: Database,
    deploymentId: string,
    entries: readonly DeploymentLogEntry[],
) {
    const rows = entries.flatMap(({ text, metadata = {} }) => {
        const line = logLine(text);

        return line ? [{ deploymentId, text: line, metadata }] : [];
    });

    if (rows.length === 0) return;
    await db.insert(deploymentLogs).values(rows);
}

const LOG_BATCH_SIZE = 50;

const LOG_FLUSH_INTERVAL_MS = 200;

/**
 * Buffers items and flushes them in order every `flushIntervalMs` or when `batchSize` items
 * accumulate. Always await `flush()` in a `finally` block so trailing entries are written.
 */
export function createLogBatcher<T>(
    write: (entries: T[]) => Promise<void>,
    batchSize = LOG_BATCH_SIZE,
    flushIntervalMs = LOG_FLUSH_INTERVAL_MS,
) {
    let buffer: T[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = Promise.resolve();

    const drain = () => {
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }

        if (buffer.length === 0) return pending;

        const batch = buffer;

        buffer = [];
        pending = pending.then(() =>
            write(batch).catch((error) =>
                // Drizzle's own message repeats the log lines; its cause is Postgres's.
                console.error("Saving deployment logs failed:", error?.cause ?? error),
            ),
        );

        return pending;
    };

    return {
        push(entry: T) {
            buffer.push(entry);

            if (buffer.length >= batchSize) {
                void drain();
            } else if (!timer) {
                timer = setTimeout(() => {
                    timer = undefined;
                    void drain();
                }, flushIntervalMs);
            }
        },
        flush: drain,
    };
}

/** Batches deployment log lines into multi-row inserts so verbose streams don't flood Postgres. */
export function createDeploymentLogBatcher(
    db: Database,
    deploymentId: string,
    batchSize = LOG_BATCH_SIZE,
    flushIntervalMs = LOG_FLUSH_INTERVAL_MS,
) {
    const batcher = createLogBatcher<DeploymentLogEntry>(
        (entries) => appendDeploymentLogs(db, deploymentId, entries),
        batchSize,
        flushIntervalMs,
    );

    return {
        push(text: string, level: DeploymentLogLevel = "info", event?: string) {
            batcher.push({ text, metadata: { level, ...(event && { event }) } });
        },
        flush: batcher.flush,
    };
}

export function listDeployments(db: Database, clusterId: string, limit = 20, visibility?: SQL) {
    return db
        .select({
            ...getTableColumns(deployments),
            projectId: resources.projectId,
            environmentId: resources.environmentId,
        })
        .from(deployments)
        .leftJoin(resources, eq(deployments.resourceId, resources.id))
        .where(and(eq(deployments.clusterId, clusterId), visibility))
        .orderBy(newestDeploymentFirst)
        .limit(limit);
}

export async function getDeploymentWithLogs(db: Database, id: string) {
    const [row] = await db
        .select({
            ...getTableColumns(deployments),
            resourceName: resources.name,
            projectId: projects.id,
            projectName: projects.name,
            environmentId: resources.environmentId,
        })
        .from(deployments)
        .leftJoin(resources, eq(deployments.resourceId, resources.id))
        .leftJoin(projects, eq(resources.projectId, projects.id))
        .where(eq(deployments.id, id))
        .limit(1);

    if (!row) return null;

    // The newest lines, oldest first, so a long log still shows how it ends.
    const newest = await db
        .select()
        .from(deploymentLogs)
        .where(eq(deploymentLogs.deploymentId, id))
        .orderBy(desc(deploymentLogs.id))
        .limit(MAX_LOGS);

    return { ...row, logs: newest.reverse() };
}

/** The null IDs are a subscription-ready event: invalidate once to close the list/read race. */
export async function* watchDeploymentChanges(
    db: Database,
    options: { signal?: AbortSignal; deploymentId?: string; includeLogs?: boolean } = {},
): AsyncGenerator<{ deploymentId: string | null; clusterId: string | null }> {
    const { signal, deploymentId, includeLogs = true } = options;
    const channel = includeLogs ? "deployment_changes" : "deployment_list_changes";

    for await (const change of watchChannel(db, channel, { signal, id: deploymentId }))
        yield { deploymentId: change.id, clusterId: change.relatedId };
}

/** Replay all committed logs, then read only on notifications. Final logs precede terminal status. */
export async function* watchDeployment(
    db: Database,
    id: string,
    options: { afterId?: number; signal?: AbortSignal } = {},
): AsyncGenerator<{ deployment: Deployment; logs: DeploymentLog[]; complete: boolean }> {
    let cursor = options.afterId ?? 0;

    for await (const _change of watchDeploymentChanges(db, { ...options, deploymentId: id })) {
        const [deployment] = await db.select().from(deployments).where(eq(deployments.id, id));

        if (!deployment || options.signal?.aborted) return;

        let logs: DeploymentLog[];

        do {
            logs = await db
                .select()
                .from(deploymentLogs)
                .where(and(eq(deploymentLogs.deploymentId, id), gt(deploymentLogs.id, cursor)))
                .orderBy(asc(deploymentLogs.id))
                .limit(MAX_LOGS);

            if (options.signal?.aborted) return;

            cursor = logs.at(-1)?.id ?? cursor;
            yield {
                deployment,
                logs,
                complete:
                    ["ready", "failed", "cancelled"].includes(deployment.status) &&
                    logs.length < MAX_LOGS,
            };
        } while (logs.length === MAX_LOGS);

        if (["ready", "failed", "cancelled"].includes(deployment.status)) return;
    }
}
