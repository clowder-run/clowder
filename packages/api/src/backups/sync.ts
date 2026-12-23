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
import { expandAliases } from "@clowder/uncloud/compose";
import { previewCompose } from "@clowder/uncloud/preview";
import { queueBackupNotification } from "@clowder/workflows/notifications/send";
import { queueBackupSync, queueResourceDeployment } from "@clowder/workflows/runtime";
import {
    and,
    asc,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    ne,
    notInArray,
    sql,
} from "drizzle-orm";
import * as v from "valibot";
import YAML from "yaml";

import { isPreview } from "../environment-kind";
import { insertResourceDeployment } from "../resources/deployment";
import { backupVolumes, type Deployed, deployedInputs } from "./volumes";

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

// The agent gives up on a job after 23 hours.
const RESTORE_LIMIT_MS = 24 * 60 * 60_000;

// How long after its time a backup counts as overdue: it may wait for others on its machine.
const GRACE_MS = 2 * 60 * 60_000;

export const dockerVolume = v.object({ Name: v.string() });

/** What a restored Postgres is created from: its resource as it was last backed up. */
const backupResource = v.object({
    icon: v.nullable(v.string()),
    type: v.string(),
    settings: v.nullable(v.looseObject({})),
    spec: v.string(),
});

export function packResource(
    {
        icon,
        type,
        settings,
        spec,
    }: Pick<typeof resources.$inferSelect, "icon" | "type" | "settings" | "spec">,
    deployed?: Deployed,
) {
    return JSON.stringify({
        icon,
        type: type ?? "compose",
        settings: { ...settings, env: deployed?.env ?? settings?.env },
        spec: spec ?? "",
    });
}

/** Where a backup lives in its bucket. A prefix of its own, so buckets may hold other things too. */
export const backupPrefix = ({ clusterId, id }: Pick<Backup, "clusterId" | "id">) =>
    `clowder-backups/${clusterId}/${id}`;

/**
 * Until when to keep what a backup has once it stops: by its longest rule, or as long as the oldest
 * one has been kept already, since a rule for the latest 12 of a weekly backup spans 12 weeks.
 */
export const keptUntil = sql`now() + make_interval(days => greatest(
    (
        select extract(day from now() - min(${backupRuns.startedAt}))::int from ${backupRuns}
        where ${backupRuns.backupId} = ${backups.id} and ${backupRuns.status} = 'completed'
            and not ${backupRuns.expired}
    ),
    ${backups.keepDays},
    (${backups.keep} ->> 'daily')::int,
    (${backups.keep} ->> 'weekly')::int * 7,
    (${backups.keep} ->> 'monthly')::int * 31,
    (${backups.keep} ->> 'yearly')::int * 366
))`;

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
                const busy = await syncCluster(db, next.id, clusterId !== undefined, signal);

                // One the schedule started is followed like one asked for by hand.
                if (busy) await queueBackupSync(next.id).catch(() => {});
            } catch (error) {
                // One cluster's failure must not stop the others.
                signal.throwIfAborted();
                console.error(`Syncing the backups of cluster ${next.id} failed:`, error);
                await saveUnreachable(
                    db,
                    next.id,
                    error instanceof Error ? error.message : "Unknown error.",
                );
            }
        }
    };

    await Promise.all(Array.from({ length: CLUSTER_CONCURRENCY }, worker));
}

/** Returns whether a backup or restore still runs there. */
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
        if (!acquired) return false;

        const deadline = Date.now() + FOLLOW_MS;

        while (await syncOnce(db, clusterId, signal)) {
            if (!follow || Date.now() > deadline) return true;

            await sleep(FOLLOW_EVERY_MS, undefined, { signal });
        }

        return false;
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
    const changed = await refreshResources(db, clusterId);

    const enabled = await db
        .select({ backup: backups, bucket: s3Buckets, connection: s3Connections })
        .from(backups)
        .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backups.bucketId))
        .innerJoin(s3Connections, eq(s3Connections.id, s3Buckets.connectionId))
        .where(and(eq(backups.clusterId, clusterId), eq(backups.enabled, true)))
        .orderBy(asc(backups.id));

    const active = enabled.filter(({ bucket }) => bucket.status === "ready");

    // One still being set up is only a matter of time.
    for (const { backup, bucket } of enabled)
        if (bucket.status === "failed")
            await saveProblem(
                db,
                backup.id,
                `The bucket ${bucket.name} couldn't be set up: ${bucket.error ?? "unknown error"}`,
            );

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

    // Turned off, but the agent that ran them may not know yet.
    const leaving = await db
        .select({ id: backups.id, machineId: backups.machineId })
        .from(backups)
        .where(
            and(
                eq(backups.clusterId, clusterId),
                eq(backups.enabled, false),
                isNotNull(backups.machineId),
            ),
        );

    const { machines, agents, failure } = await runningAgents(
        uc,
        active.length > 0 || restores.length > 0 || leaving.length > 0,
        await isBusy(db, clusterId),
        signal,
    );

    const { items } = await unwrap(uc.GET("/api/v1/volumes", { signal: bounded(signal, 30_000) }));

    const homes = Map.groupBy(items, ({ volume }) => v.parse(dockerVolume, volume).Name);
    const problems = new Map<string, string>(changed);

    const plans = new Map<string, BackupPlan>(
        machines.map(({ id }) => [id, { backups: [], restores: [] }]),
    );

    for (const { backup, bucket, connection } of active) {
        // Copying a server's files would look like a backup and not be one.
        if (changed.has(backup.id)) continue;

        const machineIds = new Set(homes.get(backup.dockerVolume)?.map((item) => item.machineId));
        // A machine can leave its volumes out of one listing. Its agent would start over without it.
        const home = [...machineIds][0] ?? backup.machineId;

        if (!machineIds.size)
            problems.set(backup.id, "The volume isn't on any machine that answers.");

        if (!home) continue;

        if (machineIds.size > 1)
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
                schedule: { cron: backup.cron, timeZone: backup.timeZone },
                keep: { ...backup.keep, days: backup.keepDays },
                pitr: backup.pitr,
                request: backup.request ?? undefined,
            });
    }

    for (const { restore, backup, bucket, connection, run } of restores) {
        const machine = machines.find(({ name }) => name === restore.machine);

        if (!(machine && agents.get(machine.id)?.running)) {
            // Longer than any restore may take.
            if (Date.now() - restore.createdAt.getTime() > RESTORE_LIMIT_MS)
                await finishRestore(
                    db,
                    uc,
                    { restore, backup },
                    { status: "failed", error: `The machine ${restore.machine} didn't answer.` },
                    signal,
                );
            continue;
        }

        const from = restore.target ? await runBefore(db, backup.id, restore.target) : run;

        plans.get(machine.id)?.restores.push({
            id: restore.id,
            kind: backup.kind,
            storage: storage(backup, bucket, connection),
            volume: restore.dockerVolume,
            snapshot: from?.snapshot ?? undefined,
            target: restore.target?.toISOString(),
            source: from?.source ?? undefined,
        });
    }

    const requested = new Set<string>();
    // Whether an agent is still letting go of a backup, which is over in a moment.
    let letting = false;

    for (const [machineId, plan] of plans) {
        const agent = agents.get(machineId);

        if (!agent?.running) {
            for (const { id } of plan.backups)
                problems.set(
                    id,
                    failure
                        ? `The backup agent (${backupAgentImage()}) couldn't be started: ${failure}`
                        : "The backup agent isn't running on the volume's machine.",
                );
            continue;
        }

        let status: BackupStatus;

        let changed: boolean;
        const planned = plan.backups.map(({ id }) => id);

        try {
            status = await backupStatus(uc, agent.id, bounded(signal, 60_000));

            if (planned.length)
                await db.update(backups).set({ machineId }).where(inArray(backups.id, planned));

            changed = await applyBackupPlan(
                uc,
                agent.id,
                plan,
                status.plan,
                bounded(signal, 60_000),
            );
        } catch (error) {
            // The other machines' backups go on.
            signal.throwIfAborted();
            console.error(`The backup agent on machine ${machineId} failed:`, error);

            for (const { id } of plan.backups)
                problems.set(
                    id,
                    `The backup agent doesn't answer: ${error instanceof Error ? error.message : "unknown error"}`,
                );
            continue;
        }

        for (const { id, request } of plan.backups) {
            const state = status.backups[id];

            if (request && state?.request !== request) requested.add(id);

            const backup = active.find((row) => row.backup.id === id)?.backup;

            if (state)
                await saveBackup(
                    db,
                    id,
                    machineId,
                    backup?.kind === "postgres" ? backup.resource : null,
                    state,
                    status.next[id],
                );

            if (state?.pitrError) problems.set(id, state.pitrError);
        }

        // It forgets a backup once nothing of it runs anymore.
        const released = leaving.flatMap(({ id, machineId: last }) =>
            last === machineId && !changed && !status.backups[id] ? [id] : [],
        );

        if (leaving.some(({ id, machineId: last }) => last === machineId && !released.includes(id)))
            letting = true;

        if (released.length)
            await db.update(backups).set({ machineId: null }).where(inArray(backups.id, released));

        await stopForgotten(
            db,
            [...planned, ...released],
            Object.values(status.backups).flatMap(({ runs }) => runs?.map(({ id }) => id) ?? []),
        );

        for (const { id } of plan.restores) {
            const state = status.restores[id];
            const row = restores.find(({ restore }) => restore.id === id);

            if (row && state && state.status !== "running")
                await finishRestore(db, uc, row, state, signal);
        }
    }

    for (const { backup } of active) await saveProblem(db, backup.id, problems.get(backup.id));

    await releaseRemovedMachines(
        db,
        uc,
        leaving.filter(({ machineId }) => !plans.has(machineId!)),
        signal,
    );
    await deleteExpired(db, clusterId, signal);

    return letting || requested.size > 0 || (await isBusy(db, clusterId));
}

/** Ends runs an agent doesn't know about anymore, such as one of a backup turned off meanwhile. */
async function stopForgotten(db: Database, backupIds: string[], known: string[]) {
    if (!backupIds.length) return;

    await db
        .update(backupRuns)
        .set({ status: "stopped", finishedAt: new Date() })
        .where(
            and(
                inArray(backupRuns.backupId, backupIds),
                eq(backupRuns.status, "running"),
                notInArray(backupRuns.id, known),
            ),
        );
}

/** A machine that left the cluster, unlike one that is only down, never works on them again. */
async function releaseRemovedMachines(
    db: Database,
    uc: UcClient,
    leaving: { id: string; machineId: string | null }[],
    signal: AbortSignal,
) {
    if (!leaving.length) return;

    const { items } = await unwrap(uc.GET("/api/v1/machines", { signal: bounded(signal, 30_000) }));
    const members = new Set(items.map(({ id }) => id));
    const gone = leaving.flatMap(({ id, machineId }) => (members.has(machineId!) ? [] : [id]));

    if (!gone.length) return;

    await db.update(backups).set({ machineId: null }).where(inArray(backups.id, gone));
    await stopForgotten(db, gone, []);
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

    let failure: string | undefined;

    try {
        await deployBackupAgent(uc, image, bounded(signal, DEPLOY_TIMEOUT_MS));
    } catch (error) {
        // Machines whose agent runs go on with it.
        signal.throwIfAborted();
        console.error(`Deploying the backup agent ${image} failed:`, error);
        failure = error instanceof Error ? error.message : "unknown error";
    }

    return { machines, agents: await backupAgents(uc, bounded(signal, 30_000)), failure };
}

/** Backups of deleted resources stop, and stay restorable for as long as they'd have been kept. */
async function retireBackups(db: Database, clusterId: string) {
    await db
        .update(backups)
        .set({
            enabled: false,
            problem: null,
            expiresAt: keptUntil,
        })
        .where(
            and(
                eq(backups.clusterId, clusterId),
                eq(backups.enabled, true),
                isNull(backups.resourceId),
            ),
        );
}

/**
 * Follows each resource's moves and deploys, so a backup finds its service and restores its latest
 * settings. Returns why some can't go on as they were set up.
 */
async function refreshResources(db: Database, clusterId: string) {
    const rows = await db
        .select({ backup: backups, resource: resources })
        .from(backups)
        .innerJoin(resources, eq(resources.id, backups.resourceId))
        .where(and(eq(backups.clusterId, clusterId), eq(backups.enabled, true)));

    const problems = new Map<string, string>();

    const deployed = await deployedInputs(
        db,
        rows.map(({ resource }) => resource.id),
    );

    for (const { backup, resource } of rows) {
        const inputs = deployed.get(resource.id);

        const found = backupVolumes(
            resource,
            await isPreview(db, resource.environmentId),
            inputs,
        ).find(({ name }) => name === backup.volume);

        if (found?.unsupported) problems.set(backup.id, found.unsupported);
        else if (found && found.kind !== backup.kind)
            problems.set(
                backup.id,
                "The volume is used for something else now. Set up its backups again.",
            );

        const next = {
            projectId: resource.projectId,
            environmentId: resource.environmentId,
            // A volume dropped from the Compose file is still on the machine.
            dockerVolume: found?.dockerVolume ?? backup.dockerVolume,
            service: found?.service ?? backup.service,
            resource: resource.spec ? packResource(resource, inputs) : backup.resource,
        };

        // SAFETY: Object.keys returns exactly the keys of this literal.
        if ((Object.keys(next) as (keyof typeof next)[]).some((key) => next[key] !== backup[key]))
            await db.update(backups).set(next).where(eq(backups.id, backup.id));
    }

    return problems;
}

/** The backup to start from for a restore to a time. */
async function runBefore(db: Database, backupId: string, target: Date) {
    const [run] = await db
        .select()
        .from(backupRuns)
        .where(
            and(
                eq(backupRuns.backupId, backupId),
                eq(backupRuns.status, "completed"),
                eq(backupRuns.expired, false),
                lte(backupRuns.finishedAt, target),
            ),
        )
        .orderBy(desc(backupRuns.finishedAt))
        .limit(1);

    return run ?? null;
}

async function saveBackup(
    db: Database,
    backupId: string,
    machineId: string,
    resource: string | null,
    { runs, snapshots, storedBytes, pitrFrom, pitrTo }: BackupStatus["backups"][string],
    nextAt?: Date,
) {
    // The agent starts an interrupted one over, so it's neither a backup nor a failure.
    const interrupted = (runs ?? []).flatMap((run) => (run.interrupted ? [run.id] : []));

    // Finished ones never change, and a year of hourly ones wouldn't fit in one statement.
    const stored = new Set(
        (
            await db
                .select({ id: backupRuns.id })
                .from(backupRuns)
                .where(and(eq(backupRuns.backupId, backupId), ne(backupRuns.status, "running")))
        ).map(({ id }) => id),
    );

    const kept = (runs ?? []).filter((run) => !run.interrupted && !stored.has(run.id));

    if (interrupted.length) await db.delete(backupRuns).where(inArray(backupRuns.id, interrupted));

    if (kept.length)
        await db
            .insert(backupRuns)
            .values(kept.map((run) => ({ ...runColumns(backupId, machineId, run), resource })))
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
                setWhere: eq(backupRuns.status, "running"),
            });

    if (snapshots?.length)
        await db
            .update(backupRuns)
            .set({ expired: sql`not ${backupRuns.expired}` })
            .where(
                and(
                    eq(backupRuns.backupId, backupId),
                    eq(backupRuns.status, "completed"),
                    sql`${backupRuns.expired} = (${backupRuns.snapshot} = any(${sql.param(snapshots)}::text[]))`,
                ),
            );

    await db
        .update(backups)
        .set({
            storedBytes,
            nextAt: nextAt ?? null,
            pitrFrom: pitrFrom ?? null,
            pitrTo: pitrTo ?? null,
        })
        .where(eq(backups.id, backupId));
}

function runColumns(backupId: string, machineId: string, run: Run): typeof backupRuns.$inferInsert {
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
        machineId,
    };
}

/** Why a backup isn't up to date, from what the agent did last. */
export function backupProblem(
    backup: Pick<Backup, "createdAt" | "nextAt">,
    runs: { status: string; startedAt: Date; error: string | null }[],
    now = Date.now(),
) {
    // One someone stopped is neither a backup nor a failure.
    const last = runs
        .filter(({ status }) => status === "completed" || status === "failed")
        .toSorted((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];

    if (last?.status === "failed") return last.error ?? "The last backup failed.";

    if (runs.some(({ status }) => status === "running")) return null;

    const expected = backup.nextAt ?? backup.createdAt;

    return now - expected.getTime() > GRACE_MS ? "The last backup is overdue." : null;
}

/**
 * Says why backups that never ran don't start. The others go on without Clowder, and the cluster's
 * own health check tells when it can't be reached.
 */
async function saveUnreachable(db: Database, clusterId: string, message: string) {
    const waiting = await db
        .select({ id: backups.id })
        .from(backups)
        .leftJoin(backupRuns, eq(backupRuns.backupId, backups.id))
        .where(
            and(eq(backups.clusterId, clusterId), eq(backups.enabled, true), isNull(backupRuns.id)),
        );

    for (const { id } of waiting)
        await saveProblem(db, id, `Clowder couldn't start the backup: ${message}`);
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
    run?: typeof backupRuns.$inferSelect | null;
};

/** What a restored database deploys: without what the original holds, its data in its own volume. */
function restoredCompose(spec: string, volume: string) {
    const compose = previewCompose(spec);
    const doc = YAML.parseDocument(compose);

    if (doc.errors.length || !expandAliases(doc)) return compose;

    // Previews share external volumes. This would be a second server on the original's files.
    const pins = ["external", "name"].filter((key) => doc.hasIn(["volumes", volume, key]));

    for (const key of pins) doc.deleteIn(["volumes", volume, key]);

    return pins.length ? doc.toString() : compose;
}

/** Turns the filled volume into a volume card or, with a Postgres in it, a deployed database. */
async function finishRestore(
    db: Database,
    uc: UcClient,
    { restore, backup, run }: Restoring,
    state: BackupStatus["restores"][string],
    signal: AbortSignal,
) {
    const finishedAt = state.finishedAt ?? new Date();

    if (state.status === "failed") {
        // Nothing uses it, and half a restore helps nobody.
        if (!state.occupied)
            await unwrap(
                uc.DELETE("/api/v1/machines/{machine}/volumes/{volume}", {
                    params: { path: { machine: restore.machine, volume: restore.dockerVolume } },
                    signal: bounded(signal, 30_000),
                }),
            ).catch(() => {});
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

    // As it was when the backup was made: a newer Postgres may not open its files.
    const from = restore.target ? await runBefore(db, backup.id, restore.target) : run;
    const original = v.parse(backupResource, JSON.parse(from?.resource ?? backup.resource));

    const resource = await db.transaction(async (tx) => {
        const [created] = await tx
            .insert(resources)
            .values({
                id: randomUUID(),
                name: restore.name,
                slug: restore.slug,
                icon: original.icon,
                type: original.type,
                draftSpec: restoredCompose(original.spec, backup.volume),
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
                isNull(backups.machineId),
                sql`not exists (
                    select 1 from ${backupRestores}
                    where ${backupRestores.backupId} = ${backups.id}
                        and ${backupRestores.status} = 'running'
                )`,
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
