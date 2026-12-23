import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ORPCError } from "@orpc/server";
import { backupAgentImage } from "@clowder/config/env";
import type { Database } from "@clowder/db";
import {
    backupBuckets,
    backupRestores,
    backupRuns,
    backups,
    resources,
    s3Buckets,
    s3Connections,
    volumes,
} from "@clowder/db/schema/index";
import { addVolumeCard } from "@clowder/db/volumes";
import { deleteS3Prefix, s3BucketTarget } from "@clowder/s3";
import { hasSidecar, ucClient, unwrap, type UcClient } from "@clowder/uncloud";
import {
    applyBackupPlan,
    backupAgents,
    backupStatus,
    deployBackupAgent,
    type BackupPlan,
    type BackupStatus,
    type BackupStorage,
} from "@clowder/uncloud/backup-agent";
import { previewCompose } from "@clowder/uncloud/preview";
import { removeVolume } from "@clowder/uncloud/sandbox";
import { queueBackupNotification } from "@clowder/workflows/notifications/send";
import { queueResourceDeployment } from "@clowder/workflows/runtime";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, notInArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { isPreview } from "../environment-kind";
import { insertResourceDeployment } from "../resources/deployment";
import { backupVolumes } from "./volumes";

type Backup = typeof backups.$inferSelect;

type Bucket = typeof s3Buckets.$inferSelect;

type Connection = typeof s3Connections.$inferSelect;

type Run = NonNullable<BackupStatus["backups"][string]["runs"]>[number];

// Each holds a connection of the worker's pool for its lock.
const CLUSTER_CONCURRENCY = 2;

// How long a sync asked for by hand keeps following a backup or restore, so its progress shows.
const FOLLOW_MS = 2 * 60_000;

const FOLLOW_EVERY_MS = 3_000;

const DEPLOY_TIMEOUT_MS = 5 * 60_000;

// A daily backup is late after 26 hours: its day, plus time to run.
const GRACE_MS = 2 * 60 * 60_000;

const DAY_MS = 24 * 60 * 60_000;

export const dockerVolume = v.object({ Name: v.string() });

/** What a restored Postgres is created from: its resource as it was last backed up. */
const backupResource = v.object({
    icon: v.nullable(v.string()),
    type: v.string(),
    settings: v.nullable(v.looseObject({})),
    spec: v.string(),
});

export function packResource({
    icon,
    type,
    settings,
    spec,
}: Pick<typeof resources.$inferSelect, "icon" | "type" | "settings" | "spec">) {
    return JSON.stringify({ icon, type: type ?? "compose", settings, spec: spec ?? "" });
}

/** Where a backup lives in its bucket. A prefix of its own, so buckets may hold other things too. */
export const backupPrefix = ({ clusterId, id }: Pick<Backup, "clusterId" | "id">) =>
    `clowder-backups/${clusterId}/${id}`;

function storage(backup: Backup, bucket: Bucket, connection: Connection): BackupStorage {
    const target = s3BucketTarget(connection, bucket.resourceId, bucket.encryptedCredentials);

    return {
        endpoint: target.endpoint,
        region: target.region,
        pathStyle: target.forcePathStyle,
        bucket: bucket.name,
        prefix: backupPrefix(backup),
        accessKey: target.credentials.accessKey,
        secretKey: target.credentials.secretKey,
        key: backup.key,
    };
}

/**
 * Brings clusters in line with the backups set up on them: runs the agent on their machines, hands
 * it its plan, stores what it did, and finishes restores. The agents work on their own in between.
 * With a cluster, it stays with it while a backup or restore runs there.
 */
export async function syncBackups(db: Database, signal: AbortSignal, clusterId?: string) {
    const rows = await db
        .selectDistinct({ id: backups.clusterId })
        .from(backups)
        .where(clusterId ? eq(backups.clusterId, clusterId) : undefined);

    const worker = async () => {
        for (let next = rows.pop(); next; next = rows.pop()) {
            signal.throwIfAborted();

            try {
                await syncCluster(db, next.id, clusterId !== undefined, signal);
            } catch (error) {
                // One cluster's failure must not stop the others.
                signal.throwIfAborted();
                console.error(`Syncing the backups of cluster ${next.id} failed:`, error);
            }
        }
    };

    await Promise.all(Array.from({ length: CLUSTER_CONCURRENCY }, worker));
}

async function syncCluster(db: Database, clusterId: string, follow: boolean, signal: AbortSignal) {
    const lock = await db.$client.connect();
    let acquired = false;

    try {
        const result = await lock.query<{ acquired: boolean }>(
            "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
            [`clowder:backups:${clusterId}`],
        );

        acquired = result.rows[0]?.acquired === true;

        // Whoever has it reads the same rows.
        if (!acquired) return;

        const deadline = Date.now() + FOLLOW_MS;

        while (await syncOnce(db, clusterId, signal)) {
            if (!follow || Date.now() > deadline) return;

            await sleep(FOLLOW_EVERY_MS, undefined, { signal });
        }
    } finally {
        try {
            if (acquired)
                await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
                    `clowder:backups:${clusterId}`,
                ]);
        } finally {
            lock.release();
        }
    }
}

/** One pass over a cluster. Returns whether a backup or restore is on its way there. */
async function syncOnce(db: Database, clusterId: string, signal: AbortSignal) {
    const cluster = await db.query.clusters.findFirst({ where: { id: clusterId } });

    if (!cluster || cluster.provisioning || !hasSidecar(cluster)) return false;

    await retireBackups(db, clusterId);
    await refreshResources(db, clusterId);

    const active = await db
        .select({ backup: backups, bucket: s3Buckets, connection: s3Connections })
        .from(backups)
        .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backups.bucketId))
        .innerJoin(s3Connections, eq(s3Connections.id, s3Buckets.connectionId))
        .where(
            and(
                eq(backups.clusterId, clusterId),
                eq(backups.enabled, true),
                eq(s3Buckets.status, "ready"),
            ),
        )
        .orderBy(asc(backups.id));

    const restores = await db
        .select({
            restore: backupRestores,
            backup: backups,
            bucket: s3Buckets,
            connection: s3Connections,
            run: backupRuns,
        })
        .from(backupRestores)
        .innerJoin(backups, eq(backups.id, backupRestores.backupId))
        .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backups.bucketId))
        .innerJoin(s3Connections, eq(s3Connections.id, s3Buckets.connectionId))
        .leftJoin(backupRuns, eq(backupRuns.id, backupRestores.runId))
        .where(and(eq(backups.clusterId, clusterId), eq(backupRestores.status, "running")))
        .orderBy(asc(backupRestores.id));

    const uc = ucClient(cluster.sidecarUrl, {
        token: cluster.sidecarToken,
        certificate: cluster.sidecarCertificate,
    });

    const { machines, agents } = await runningAgents(
        uc,
        active.length > 0 || restores.length > 0,
        await isBusy(db, clusterId),
        signal,
    );

    const { items } = await unwrap(
        uc.GET("/api/v1/volumes", { signal: bounded(signal, 30_000) }),
    );

    const homes = Map.groupBy(items, ({ volume }) => v.parse(dockerVolume, volume).Name);
    const problems = new Map<string, string>();
    const plans = new Map<string, BackupPlan>(
        machines.map(({ id }) => [id, { backups: [], restores: [] }]),
    );

    for (const { backup, bucket, connection } of active) {
        const machineIds = new Set(homes.get(backup.dockerVolume)?.map((item) => item.machineId));
        const [home] = machineIds;

        if (!home) problems.set(backup.id, "The volume isn't on any machine that answers.");
        else if (machineIds.size > 1)
            problems.set(
                backup.id,
                "The volume is on several machines, which backups don't support yet.",
            );
        else
            plans.get(home)?.backups.push({
                id: backup.id,
                kind: backup.kind,
                storage: storage(backup, bucket, connection),
                volume: backup.dockerVolume,
                service: backup.service ?? undefined,
                schedule: {
                    every: backup.every,
                    weekday: backup.weekday,
                    at: backup.at,
                    timeZone: backup.timeZone,
                },
                keepDays: backup.keepDays,
                pitr: backup.pitr,
                request: backup.request ?? undefined,
            });
    }

    for (const { restore, backup, bucket, connection, run } of restores) {
        const machine = machines.find(({ name }) => name === restore.machine);

        if (!machine) continue;

        plans.get(machine.id)?.restores.push({
            id: restore.id,
            kind: backup.kind,
            storage: storage(backup, bucket, connection),
            volume: restore.dockerVolume,
            snapshot: restore.target ? undefined : (run?.snapshot ?? undefined),
            target: restore.target?.toISOString(),
            source: (run?.source ?? (await sourceBefore(db, backup.id, restore.target))) ?? undefined,
        });
    }

    const requested = new Set<string>();

    for (const [machineId, plan] of plans) {
        const agent = agents.get(machineId);

        if (!agent?.running) {
            for (const { id } of plan.backups)
                problems.set(id, "The backup agent isn't running on the volume's machine.");
            continue;
        }

        const status = await backupStatus(uc, agent.id, bounded(signal, 60_000));

        await applyBackupPlan(uc, agent.id, plan, status.plan, bounded(signal, 60_000));

        for (const { id, request } of plan.backups) {
            const state = status.backups[id];

            if (request && state?.request !== request) requested.add(id);

            if (state) await saveBackup(db, id, state);
        }

        for (const { id } of plan.restores) {
            const state = status.restores[id];
            const row = restores.find(({ restore }) => restore.id === id);

            if (row && state && state.status !== "running")
                await finishRestore(db, uc, row, state, signal);
        }
    }

    for (const { backup } of active) await saveProblem(db, backup.id, problems.get(backup.id));

    await deleteExpired(db, clusterId, signal);

    return requested.size > 0 || (await isBusy(db, clusterId));
}

const bounded = (signal: AbortSignal, ms: number) =>
    AbortSignal.any([signal, AbortSignal.timeout(ms)]);

/** Whether a first backup, a running one or a restore is on its way on the cluster. */
async function isBusy(db: Database, clusterId: string) {
    const { rows } = await db.execute<{ busy: boolean }>(sql`
        select exists (
            select 1 from ${backups}
            left join ${backupRuns} on ${backupRuns.backupId} = ${backups.id}
            where ${backups.clusterId} = ${clusterId} and ${backups.enabled}
                and ${backups.problem} is null
                and (${backupRuns.id} is null or ${backupRuns.status} = 'running')
        ) or exists (
            select 1 from ${backupRestores}
            join ${backups} on ${backups.id} = ${backupRestores.backupId}
            where ${backups.clusterId} = ${clusterId} and ${backupRestores.status} = 'running'
        ) as busy`);

    return rows[0]?.busy === true;
}

/** The cluster's machines and the agent on each, deployed first where it's missing or outdated. */
async function runningAgents(uc: UcClient, needed: boolean, busy: boolean, signal: AbortSignal) {
    const { items: machines } = await unwrap(
        uc.GET("/api/v1/machines", {
            params: { query: { available: true } },
            signal: bounded(signal, 30_000),
        }),
    );

    const agents = await backupAgents(uc, bounded(signal, 30_000));
    const image = backupAgentImage();

    const missing = machines.some(({ id }) => !agents.has(id));
    // Replacing an agent stops what it's doing, so a new version waits for that.
    const outdated = !busy && [...agents.values()].some((agent) => agent.image !== image);

    if (!needed || !(missing || outdated)) return { machines, agents };

    await deployBackupAgent(uc, image, bounded(signal, DEPLOY_TIMEOUT_MS));

    return { machines, agents: await backupAgents(uc, bounded(signal, 30_000)) };
}

/** Backups of deleted resources stop, and stay restorable for as long as they'd have been kept. */
async function retireBackups(db: Database, clusterId: string) {
    await db
        .update(backups)
        .set({
            enabled: false,
            problem: null,
            expiresAt: sql`now() + make_interval(days => ${backups.keepDays})`,
        })
        .where(
            and(
                eq(backups.clusterId, clusterId),
                eq(backups.enabled, true),
                isNull(backups.resourceId),
            ),
        );
}

/** Follows each resource's moves and deploys, so a backup finds its service and restores its latest settings. */
async function refreshResources(db: Database, clusterId: string) {
    const rows = await db
        .select({ backup: backups, resource: resources })
        .from(backups)
        .innerJoin(resources, eq(resources.id, backups.resourceId))
        .where(and(eq(backups.clusterId, clusterId), eq(backups.enabled, true)));

    for (const { backup, resource } of rows) {
        const found = backupVolumes(resource, await isPreview(db, resource.environmentId)).find(
            ({ name }) => name === backup.volume,
        );

        const next = {
            projectId: resource.projectId,
            environmentId: resource.environmentId,
            // A volume dropped from the Compose file is still on the machine.
            dockerVolume: found?.dockerVolume ?? backup.dockerVolume,
            service: found?.service ?? backup.service,
            resource: resource.spec ? packResource(resource) : backup.resource,
        };

        // SAFETY: Object.keys returns exactly the keys of this literal.
        if ((Object.keys(next) as (keyof typeof next)[]).some((key) => next[key] !== backup[key]))
            await db.update(backups).set(next).where(eq(backups.id, backup.id));
    }
}

/** The Postgres of the last backup before `target`, for a restore to a time rather than a backup. */
async function sourceBefore(db: Database, backupId: string, target: Date | null) {
    if (!target) return null;

    const [run] = await db
        .select({ source: backupRuns.source })
        .from(backupRuns)
        .where(
            and(
                eq(backupRuns.backupId, backupId),
                eq(backupRuns.status, "completed"),
                lt(backupRuns.finishedAt, target),
            ),
        )
        .orderBy(desc(backupRuns.finishedAt))
        .limit(1);

    return run?.source ?? null;
}

async function saveBackup(
    db: Database,
    backupId: string,
    { runs, snapshots, storedBytes, pitrFrom, pitrTo, pitrError }: BackupStatus["backups"][string],
) {
    // The agent starts an interrupted one over, so it's neither a backup nor a failure.
    const interrupted = (runs ?? []).flatMap((run) => (run.interrupted ? [run.id] : []));
    const kept = (runs ?? []).filter((run) => !run.interrupted);

    if (interrupted.length) await db.delete(backupRuns).where(inArray(backupRuns.id, interrupted));

    if (kept.length)
        await db
            .insert(backupRuns)
            .values(kept.map((run) => runColumns(backupId, run)))
            .onConflictDoUpdate({
                target: backupRuns.id,
                set: {
                    kind: sql`excluded.kind`,
                    status: sql`excluded.status`,
                    finishedAt: sql`excluded.finished_at`,
                    snapshot: sql`excluded.snapshot`,
                    addedBytes: sql`excluded.added_bytes`,
                    error: sql`excluded.error`,
                    source: sql`excluded.source`,
                },
                // Most were stored before, and a finished one never changes.
                setWhere: eq(backupRuns.status, "running"),
            });

    if (snapshots?.length)
        await db
            .update(backupRuns)
            .set({ expired: true })
            .where(
                and(
                    eq(backupRuns.backupId, backupId),
                    eq(backupRuns.expired, false),
                    eq(backupRuns.status, "completed"),
                    notInArray(backupRuns.snapshot, snapshots),
                ),
            );

    await db
        .update(backups)
        .set({ storedBytes, pitrFrom: pitrFrom ?? null, pitrTo: pitrTo ?? null })
        .where(eq(backups.id, backupId));

    if (pitrError) await saveProblem(db, backupId, pitrError);
}

function runColumns(backupId: string, run: Run): typeof backupRuns.$inferInsert {
    return {
        id: run.id,
        backupId,
        trigger: run.trigger,
        kind: run.kind,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt ?? null,
        snapshot: run.snapshot ?? null,
        addedBytes: run.addedBytes,
        error: run.error ?? null,
        source: run.source ?? null,
    };
}

/** Why a backup isn't up to date, from what the agent did last. */
export function backupProblem(
    backup: Pick<Backup, "createdAt" | "every">,
    runs: { status: string; startedAt: Date; error: string | null }[],
    now = Date.now(),
) {
    const last = runs
        .filter(({ status }) => status !== "running")
        .toSorted((a, b) => b.startedAt.getTime() - a.startedAt.getTime());

    if (last[0]?.status === "failed") return last[0].error ?? "The last backup failed.";

    const good = last.find(({ status }) => status === "completed")?.startedAt ?? backup.createdAt;
    const allowed = (backup.every === "week" ? 7 : 1) * DAY_MS + GRACE_MS;

    return now - good.getTime() > allowed ? "The last backup is overdue." : null;
}

/** Stores a backup's problem, and tells the organization when it gets one or is fine again. */
async function saveProblem(db: Database, backupId: string, found?: string) {
    await db.transaction(async (tx) => {
        const [backup] = await tx
            .select()
            .from(backups)
            .where(eq(backups.id, backupId))
            .for("update");

        if (!backup?.enabled) return;

        const problem =
            found ??
            backupProblem(
                backup,
                await tx
                    .select({
                        status: backupRuns.status,
                        startedAt: backupRuns.startedAt,
                        error: backupRuns.error,
                    })
                    .from(backupRuns)
                    .where(eq(backupRuns.backupId, backupId))
                    .orderBy(desc(backupRuns.startedAt))
                    .limit(50),
            );

        if (problem === backup.problem) return;

        await tx.update(backups).set({ problem }).where(eq(backups.id, backupId));

        // Another reason for the same trouble isn't news.
        if ((problem === null) === (backup.problem === null)) return;

        await queueBackupNotification(tx, backupId, problem, new Date());
    });
}

type Restoring = {
    restore: typeof backupRestores.$inferSelect;
    backup: Backup;
};

/** Turns the filled volume into a volume card or, with a Postgres in it, a deployed database. */
async function finishRestore(
    db: Database,
    uc: UcClient,
    { restore, backup }: Restoring,
    state: BackupStatus["restores"][string],
    signal: AbortSignal,
) {
    const finishedAt = state.finishedAt ?? new Date();

    if (state.status === "failed") {
        // Nothing uses it, and half a restore helps nobody.
        await removeVolume(uc, restore.dockerVolume, bounded(signal, 30_000)).catch(() => {});
        await db
            .update(backupRestores)
            .set({ status: "failed", error: state.error ?? "The restore failed.", finishedAt })
            .where(eq(backupRestores.id, restore.id));

        return;
    }

    const { projectId, environmentId } = restore;

    if (backup.kind === "volume") {
        await db.transaction(async (tx) => {
            const volumeId = randomUUID();

            await tx.insert(volumes).values({
                id: volumeId,
                clusterId: backup.clusterId,
                name: restore.dockerVolume,
                machine: restore.machine,
            });
            await addVolumeCard(
                tx,
                { projectId, environmentId, groupId: null },
                volumeId,
                restore.name,
            );

            const [card] = await tx
                .select({ resourceId: volumes.resourceId })
                .from(volumes)
                .where(eq(volumes.id, volumeId));

            await tx
                .update(backupRestores)
                .set({ status: "completed", finishedAt, resourceId: card?.resourceId })
                .where(eq(backupRestores.id, restore.id));
        });

        return;
    }

    const original = v.parse(backupResource, JSON.parse(backup.resource));

    const resource = await db.transaction(async (tx) => {
        const [created] = await tx
            .insert(resources)
            .values({
                id: randomUUID(),
                name: restore.name,
                slug: restore.slug,
                icon: original.icon,
                type: original.type,
                // Without what the original already holds: hostnames, host ports and pinned volumes.
                draftSpec: previewCompose(original.spec),
                // Its volume was restored under the prefixed name.
                settings: { ...original.settings, prefixNames: true },
                projectId,
                environmentId,
            })
            .returning();

        await tx
            .update(backupRestores)
            .set({ status: "completed", finishedAt, resourceId: created?.id })
            .where(eq(backupRestores.id, restore.id));

        return created;
    });

    if (!resource) return;

    try {
        const deploymentId = await db.transaction((tx) =>
            insertResourceDeployment(tx, resource, backup.clusterId, false, {
                source: "docker",
                trigger: "manual",
            }),
        );

        // The deployment row is the outbox if the queue is unavailable.
        await queueResourceDeployment(deploymentId).catch(() => {});
    } catch (error) {
        if (!(error instanceof ORPCError)) throw error;

        // Its data is back, so it stays on the canvas for the user to fix and deploy.
        await db
            .update(backupRestores)
            .set({ error: `Restored, but not deployed: ${error.message}` })
            .where(eq(backupRestores.id, restore.id));
    }
}

/** Deletes backups past their time from their buckets, then forgets them. */
async function deleteExpired(db: Database, clusterId: string, signal: AbortSignal) {
    const rows = await db
        .select({ backup: backups, bucket: s3Buckets, connection: s3Connections })
        .from(backups)
        .innerJoin(backupBuckets, eq(backupBuckets.resourceId, backups.bucketId))
        .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backupBuckets.resourceId))
        .innerJoin(s3Connections, eq(s3Connections.id, s3Buckets.connectionId))
        .where(
            and(
                eq(backups.clusterId, clusterId),
                eq(backups.enabled, false),
                isNotNull(backups.expiresAt),
                lt(backups.expiresAt, new Date()),
            ),
        );

    for (const { backup, bucket, connection } of rows) {
        try {
            await deleteS3Prefix(
                s3BucketTarget(connection, bucket.resourceId, bucket.encryptedCredentials),
                bucket.name,
                `${backupPrefix(backup)}/`,
                signal,
            );
            await db.delete(backups).where(eq(backups.id, backup.id));
        } catch (error) {
            // The next pass goes on where this one stopped.
            signal.throwIfAborted();
            console.error(`Deleting the expired backup ${backup.id} failed:`, error);
        }
    }
}
