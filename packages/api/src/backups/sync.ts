import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { backupAgentImage } from "@clowder/config/env";
import type { Database } from "@clowder/db";
import { openAdvisoryLock } from "@clowder/db/advisory-lock";
import {
    type BackupKind,
    backupBuckets,
    backupRestores,
    backupRuns,
    backups,
    deployments,
    environments,
    resourceDeploymentInputs,
    resources,
    s3Buckets,
    s3Connections,
} from "@clowder/db/schema/index";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import { deleteS3Prefix, s3BucketTarget } from "@clowder/s3";
import { hasSidecar, ucClient, unwrap, type UcClient } from "@clowder/uncloud";
import {
    applyBackupPlan,
    backupAgents,
    backupStatus,
    completeBackupAgent,
    deployBackupAgent,
    type BackupPlan,
    type BackupStatus,
    type BackupStorage,
} from "@clowder/uncloud/backup-agent";
import { bounded } from "@clowder/uncloud/initialize-cluster";
import { queueBackupNotification } from "@clowder/workflows/notifications/send";
import { queueBackupSync } from "@clowder/workflows/runtime";
import {
    and,
    asc,
    desc,
    eq,
    exists,
    gt,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    ne,
    notInArray,
    type SQL,
    sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { type Backup, backupResource, finishRestore } from "./restore";
import {
    type BackupVolume,
    backupVolumes,
    clusterVolumes,
    type Deployed,
    deployedInputs,
    dockerVolume,
    refuseShared,
} from "./volumes";

type Bucket = typeof s3Buckets.$inferSelect;

type Connection = typeof s3Connections.$inferSelect;

type BackupState = BackupStatus["backups"][string];

type Run = NonNullable<BackupState["runs"]>[number];

// Each holds a connection of the worker's pool for its lock.
const CLUSTER_CONCURRENCY = 2;

// How long a sync asked for by hand keeps following a backup or restore, so its progress shows.
const FOLLOW_MS = 2 * 60_000;

// Every pass asks all of the cluster's agents, so a long one is followed less closely.
const FOLLOW_EVERY_MS = 3_000;

const FOLLOW_LONG_EVERY_MS = 15_000;

const FOLLOW_CLOSELY_MS = 30_000;

const DEPLOY_TIMEOUT_MS = 5 * 60_000;

// The agent gives up on a job after 23 hours.
const RESTORE_LIMIT_MS = 24 * 60 * 60_000;

// How long after its time a backup counts as overdue: it may wait for others on its machine.
const GRACE_MS = 2 * 60 * 60_000;

const mountingContainer = v.object({
    State: v.object({ Running: v.optional(v.boolean(), false) }),
    Mounts: v.nullish(v.array(v.object({ Name: v.optional(v.string()) }))),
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
                const again = await syncCluster(db, next.id, clusterId !== undefined, signal);

                // One the schedule started is followed like one asked for by hand.
                if (again) await queueBackupSync(next.id).catch(() => {});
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

/** Returns whether to come back: something still runs there, or was asked for meanwhile. */
async function syncCluster(db: Database, clusterId: string, follow: boolean, signal: AbortSignal) {
    const lock = await openAdvisoryLock(db, `clowder:backups:${clusterId}`);
    let working = false;
    let seen = new Set<string>();

    try {
        // Whoever has it looks for what it missed once it's done.
        if (!(await lock.tryAcquire())) return false;

        const started = Date.now();

        for (;;) {
            seen = await askedFor(db, clusterId);

            const progress = await syncOnce(db, clusterId, signal);

            // What only waits for something may do so for days, such as a machine that is off.
            if (!progress || !follow || Date.now() > started + FOLLOW_MS) {
                working = progress === "working";
                break;
            }

            const close = Date.now() < started + FOLLOW_CLOSELY_MS;

            await sleep(close ? FOLLOW_EVERY_MS : FOLLOW_LONG_EVERY_MS, undefined, { signal });
        }
    } finally {
        await lock.release();
    }

    // Only now: until the lock was free, the sync queued for a change gave up on it.
    return working || !(await askedFor(db, clusterId)).isSubsetOf(seen);
}

/** The backups, runs and restores people want on a cluster, by id. */
async function askedFor(db: Database, clusterId: string) {
    const { rows } = await db.execute<{ id: string | null }>(sql`
        select unnest(array[${backups.id}, ${backups.request}]) as id from ${backups}
        where ${backups.clusterId} = ${clusterId} and ${backups.enabled}
        union
        select ${backupRestores.id} from ${backupRestores}
        join ${backups} on ${backups.id} = ${backupRestores.backupId}
        where ${backups.clusterId} = ${clusterId} and ${backupRestores.status} = 'running'`);

    // A request that is over leaves a null, which is nothing new.
    return new Set(rows.flatMap(({ id }) => id ?? []));
}

/** One pass over a cluster. Returns whether a backup or restore runs there, or is about to. */
async function syncOnce(
    db: Database,
    clusterId: string,
    signal: AbortSignal,
): Promise<"working" | "waiting" | null> {
    const cluster = await db.query.clusters.findFirst({ where: { id: clusterId } });

    if (!cluster || cluster.provisioning || !hasSidecar(cluster)) return null;

    await retireBackups(db, clusterId);
    const changed = await refreshResources(db, clusterId);
    await handOver(db, clusterId);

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

    // What an agent may still work on, turned off or not.
    const held = await db
        .select()
        .from(backups)
        .where(and(eq(backups.clusterId, clusterId), isNotNull(backups.machineId)))
        .orderBy(asc(backups.id));

    const { machines, agents, failure } = await runningAgents(
        uc,
        active.length > 0 || restores.length > 0 || held.length > 0,
        (await activity(db, clusterId)).working,
        signal,
    );

    const { items } = await unwrap(uc.GET("/api/v1/volumes", { signal: bounded(signal, 30_000) }));

    for (const [id, problem] of await refreshExternal(
        db,
        uc,
        active.flatMap(({ backup }) => (backup.external ? [backup] : [])),
        signal,
    ))
        changed.set(id, problem);

    const homes = Map.groupBy(items, ({ volume }) => v.parse(dockerVolume, volume).Name);
    const problems = new Map<string, string>(changed);

    const plans = new Map<string, BackupPlan>(
        machines.map(({ id }) => [id, { backups: [], restores: [] }]),
    );

    // Whether an agent is still letting go of a backup, which is over in a moment.
    let letting = await planBackups(
        db,
        uc,
        { active, held, homes, plans, problems, changed },
        signal,
    );

    for (const { restore, backup, bucket, connection, run } of restores) {
        const machine = machines.find(({ name }) => name === restore.machine);

        if (!(machine && agents.get(machine.id)?.running)) {
            if (isStale(restore))
                await finishRestore(
                    db,
                    uc,
                    { restore, backup },
                    {
                        status: "failed",
                        error: `The machine ${restore.machine} didn't answer.`,
                        checked: false,
                    },
                    signal,
                );
            continue;
        }

        let from = run;

        // Picked once: what it deploys at the end has to match the files it started from.
        if (!from && restore.target) {
            from = await runBefore(db, backup.id, restore.target);

            if (from)
                await db
                    .update(backupRestores)
                    .set({ runId: from.id })
                    .where(eq(backupRestores.id, restore.id));
        }

        plans.get(machine.id)?.restores.push({
            id: restore.id,
            kind: backup.kind,
            storage: storage(backup, bucket, connection),
            volume: restore.dockerVolume,
            snapshot: from?.snapshot ?? undefined,
            target: restore.target?.toISOString(),
            source: from?.source ? { ...from.source, system: undefined } : undefined,
        });
    }

    const requested = new Set<string>();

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

        const silent = (error: Error) => {
            // The other machines' backups go on.
            signal.throwIfAborted();
            console.error(`The backup agent on machine ${machineId} failed:`, error);

            for (const { id } of plan.backups)
                problems.set(id, `The backup agent doesn't answer: ${error.message}`);

            return null;
        };

        const planned = plan.backups.map(({ id }) => id);
        const leaving = plan.leaving ?? [];

        const status = await wholeStatus(uc, agent.id, [...planned, ...leaving], signal).catch(
            silent,
        );

        if (!status) continue;

        // An older agent would copy the files of the running server. It's replaced once it's idle.
        const knows = ({ kind }: { kind: BackupKind }) =>
            kind !== "mysql" || status.accepts.includes(kind);

        for (const { id } of plan.backups.filter((backup) => !knows(backup)))
            if (failure)
                problems.set(
                    id,
                    `The backup agent (${backupAgentImage()}) couldn't be updated: ${failure}`,
                );

        // What it did comes first: an outdated agent may not take the plan.
        for (const { id, request } of plan.backups) {
            const state = status.backups[id];

            if (request && state?.request !== request) requested.add(id);

            const backup = active.find((row) => row.backup.id === id)?.backup;

            if (state && backup)
                await saveState(db, backup, machineId, state, status.next[id], request);

            if (state?.pitrError) problems.set(id, state.pitrError);

            if (state?.replaced && backup) {
                await startOver(db, backup);
                letting = true;
            }
        }

        for (const id of leaving) {
            const backup = held.find((row) => row.id === id);
            const state = status.backups[id];

            if (backup && state) await saveLeavingState(db, backup, machineId, state);
        }

        const settled = new Set<string>();

        for (const { id } of plan.restores) {
            const state = status.restores[id];
            const row = restores.find(({ restore }) => restore.id === id);

            // Waiting would keep the agent busy, and so from being replaced.
            const outdated = row && !knows(row.backup);

            const finished =
                state ??
                (outdated
                    ? {
                          status: "failed" as const,
                          error: "The machine's backup agent is being updated. Restore it again in a few minutes.",
                          checked: false,
                      }
                    : undefined) ??
                (row && isStale(row.restore)
                    ? {
                          status: "failed" as const,
                          error: "The backup agent never started it.",
                          checked: false,
                      }
                    : undefined);

            if (row && finished && finished.status !== "running")
                await finishRestore(db, uc, row, finished, signal).then(
                    () => settled.add(id),
                    (error: Error) => {
                        // The next pass tries again. Backups don't wait for it.
                        signal.throwIfAborted();
                        console.error(`Finishing the restore ${id} failed:`, error);
                    },
                );
        }

        if (planned.length)
            await db
                .update(backups)
                .set({ machineId })
                .where(
                    and(
                        inArray(backups.id, planned),
                        sql`${backups.machineId} is distinct from ${machineId}`,
                    ),
                );

        const changed = await applyBackupPlan(
            uc,
            agent.id,
            {
                backups: plan.backups
                    .filter(knows)
                    .map((backup) =>
                        status.accepts.includes("system")
                            ? backup
                            : { ...backup, system: undefined },
                    ),
                // One given up on must not start after all.
                restores: plan.restores.filter(
                    (restore) => !settled.has(restore.id) && knows(restore),
                ),
                leaving: status.accepts.includes("leaving") ? plan.leaving : undefined,
            },
            status.plan,
            bounded(signal, 60_000),
        ).catch(silent);

        if (changed === null) continue;

        const released = changed ? [] : leaving.filter((id) => status.backups[id]?.released);

        if (released.length < leaving.length) letting = true;

        if (released.length)
            await db.update(backups).set({ machineId: null }).where(inArray(backups.id, released));

        await stopForgotten(
            db,
            [...planned, ...released],
            Object.values(status.backups).flatMap(({ runs }) => runs?.map(({ id }) => id) ?? []),
        );
    }

    for (const { backup } of active) await saveProblem(db, backup.id, problems.get(backup.id));

    await releaseRemovedMachines(
        db,
        uc,
        held.filter(({ machineId }) => !plans.has(machineId!)),
        signal,
    );
    await deleteExpired(db, clusterId, signal);

    const { working, waiting, due } = await activity(db, clusterId);

    if (working || due) return "working";

    return letting || waiting || requested.size > 0 ? "waiting" : null;
}

/**
 * Adds each backup to the plan of the machine that has its volume, or says in `problems` why it
 * can't, and lists the ones that left a machine there. Returns whether one started over, so its
 * agent has yet to let go of it.
 */
async function planBackups(
    db: Database,
    uc: UcClient,
    {
        active,
        held,
        homes,
        plans,
        problems,
        changed,
    }: {
        active: { backup: Backup; bucket: Bucket; connection: Connection }[];
        held: Backup[];
        /** The volumes of each name, one per machine that has it. */
        homes: Map<string, { machineId: string }[]>;
        plans: Map<string, BackupPlan>;
        problems: Map<string, string>;
        /** Backups whose volume is used for something else now. */
        changed: Map<string, string>;
    },
    signal: AbortSignal,
) {
    const latest = await latestRuns(
        db,
        active.map(({ backup }) => backup.id),
    );

    const placed = active.map((row) => ({
        ...row,
        machineIds: new Set(homes.get(row.backup.dockerVolume)?.map((item) => item.machineId)),
        owner: row.backup.machineId ?? latest.machines.get(row.backup.id),
    }));

    // Machines keep the volumes of services that moved away, so where one is doesn't say which
    // copy counts.
    const isUnclear = ({
        machineIds,
        owner,
    }: Pick<(typeof placed)[number], "machineIds" | "owner">) =>
        machineIds.size > 1 || (machineIds.size === 1 && !!owner && !machineIds.has(owner));

    const users = placed.some(isUnclear) ? await volumeUsers(uc, signal) : null;
    let startedOver = false;

    for (const { backup, bucket, connection, machineIds, owner } of placed) {
        // Copying a server's files would look like a backup and not be one.
        if (changed.has(backup.id)) continue;

        const unclear = isUnclear({ machineIds, owner });
        const usedOn = [...(users?.get(backup.dockerVolume) ?? [])];

        if (unclear && usedOn.length > 1) {
            problems.set(
                backup.id,
                "The volume is in use on several machines, which backups don't support yet.",
            );
            continue;
        }

        // A machine can leave its volumes out of one listing, or be off while another still has an
        // old copy. Its agent would start over without it, and fails the next backup if the volume
        // is really gone.
        const home = unclear ? (usedOn[0] ?? owner) : ([...machineIds][0] ?? owner);

        if (!home && machineIds.size) {
            problems.set(
                backup.id,
                "The volume is on several machines, and no running service shows which one to back up.",
            );
            continue;
        }

        if (!home || !(machineIds.has(home) || plans.has(home))) {
            problems.set(backup.id, "The volume isn't on any machine that answers.");
            continue;
        }

        if (owner && home !== owner) {
            await startOver(db, backup);
            startedOver = true;
            continue;
        }

        plans.get(home)?.backups.push({
            id: backup.id,
            kind: backup.kind,
            storage: storage(backup, bucket, connection),
            volume: backup.dockerVolume,
            service: backup.service ?? undefined,
            system: latest.systems.get(backup.id),
            schedule: { cron: backup.cron, timeZone: backup.timeZone },
            keep: { ...backup.keep, days: backup.keepDays },
            pitr: backup.pitr,
            request: backup.request ?? undefined,
        });
    }

    for (const { id, machineId } of held) {
        const plan = plans.get(machineId!);

        if (plan && !plan.backups.some((backup) => backup.id === id))
            (plan.leaving ??= []).push(id);
    }

    return startedOver;
}

/** The machines where a running service mounts each volume, by the volume's name. */
async function volumeUsers(uc: UcClient, signal: AbortSignal) {
    const { items } = await unwrap(uc.GET("/api/v1/services", { signal: bounded(signal, 30_000) }));
    const users = new Map<string, Set<string>>();

    for (const { machineId, container } of items.flatMap(({ containers }) => containers)) {
        const { State, Mounts } = v.parse(mountingContainer, container);

        if (!State.Running) continue;

        for (const { Name } of Mounts ?? [])
            if (Name) users.set(Name, (users.get(Name) ?? new Set()).add(machineId));
    }

    return users;
}

/** What an agent did, with all the runs of the backups in `ids` even when not everything fits. */
async function wholeStatus(uc: UcClient, agent: string, ids: string[], signal: AbortSignal) {
    const status = await backupStatus(uc, agent, bounded(signal, 60_000));

    for (const id of ids)
        if (status.backups[id]?.partial)
            Object.assign(
                status.backups,
                (await backupStatus(uc, agent, bounded(signal, 60_000), id)).backups,
            );

    return status;
}

/** Whether a restore should have ended long ago: this is longer than any may take. */
const isStale = ({ createdAt }: typeof backupRestores.$inferSelect) =>
    Date.now() - createdAt.getTime() > RESTORE_LIMIT_MS;

/** The machine that made each backup's latest run, and the database it's a backup of. */
export async function latestRuns(db: Database, backupIds: string[]) {
    const system = sql<string>`${backupRuns.source} ->> 'system'`;

    // From each backup's newest run back, as they keep the runs of all time.
    const latest = (known: SQL, of?: SQL) => {
        const run = db
            .select({ machineId: backupRuns.machineId, system: system.as("system") })
            .from(backupRuns)
            .where(and(eq(backupRuns.backupId, backups.id), known))
            .orderBy(desc(backupRuns.startedAt))
            .limit(1)
            .as("run");

        return db
            .select({ backupId: backups.id, machineId: run.machineId, system: run.system })
            .from(backups)
            .innerJoinLateral(run, sql`true`)
            .where(and(inArray(backups.id, backupIds), of));
    };

    const [machines, systems] = await Promise.all([
        latest(isNotNull(backupRuns.machineId)),
        // A volume's runs have none, so looking for one would read them all.
        latest(isNotNull(system), eq(backups.kind, "postgres")),
    ]);

    return {
        machines: new Map(machines.map((run) => [run.backupId, run.machineId])),
        systems: new Map(systems.map((run) => [run.backupId, run.system])),
    };
}

/**
 * Starts a backup afresh somewhere else in its bucket, for data that isn't the same anymore: another
 * database would overwrite the old one's log, and a volume on another machine is a different one,
 * whose old agent may still be writing while it can't be reached.
 */
async function startOver(db: Database, { id }: Backup) {
    await db.transaction(async (tx) => {
        const [old] = await tx
            .update(backups)
            .set({ enabled: false, problem: null, expiresAt: keptUntil })
            .where(and(eq(backups.id, id), eq(backups.enabled, true)))
            .returning();

        if (!old) return;

        await tx.insert(backups).values({
            ...old,
            id: randomUUID(),
            key: randomBytes(32).toString("hex"),
            enabled: true,
            machineId: null,
            request: null,
            storedBytes: 0,
            nextAt: null,
            pitrFrom: null,
            pitrTo: null,
            expiresAt: null,
            createdAt: new Date(),
        });
    });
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

/**
 * Whether a backup or restore is running on the cluster, whether a first backup is to come, and
 * whether the schedule starts one about now. Only for a minute, since an overdue one can stay so.
 */
async function activity(db: Database, clusterId: string) {
    // `limit 1` looks up each backup's runs in the index; a join would read all of them.
    const backup = (condition: SQL) => sql`exists (
        select 1 from ${backups}
        where ${backups.clusterId} = ${clusterId} and ${backups.enabled}
            and ${backups.problem} is null and ${condition}
    )`;

    const run = (condition: SQL) => sql`(
        select ${backupRuns.id} from ${backupRuns}
        where ${backupRuns.backupId} = ${backups.id} and ${condition} limit 1
    )`;

    const { rows } = await db.execute<{ working: boolean; waiting: boolean; due: boolean }>(sql`
        select ${backup(sql`${run(sql`${backupRuns.status} = 'running'`)} is not null`)} or exists (
            select 1 from ${backupRestores}
            join ${backups} on ${backups.id} = ${backupRestores.backupId}
            where ${backups.clusterId} = ${clusterId} and ${backupRestores.status} = 'running'
        ) as working, ${backup(sql`${run(sql`true`)} is null`)} as waiting,
        ${backup(sql`${backups.nextAt} between now() - interval '1 minute' and now() + interval '5 seconds'`)} as due`);

    return rows[0] ?? { working: false, waiting: false, due: false };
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

    const missing = machines.some(({ id }) => !agents.get(id)?.running);
    // Replacing an agent stops what it's doing, so a new version waits for that.
    const outdated = !busy && [...agents.values()].some((agent) => agent.image !== image);

    if (!needed || !(missing || outdated)) return { machines, agents };

    let failure: string | undefined;

    try {
        // A deploy would also replace the outdated ones that are at work.
        if (busy && agents.size)
            await completeBackupAgent(
                uc,
                [...agents.values()].flatMap((agent) => (agent.running ? [] : [agent.id])),
                bounded(signal, DEPLOY_TIMEOUT_MS),
            );
        else await deployBackupAgent(uc, image, bounded(signal, DEPLOY_TIMEOUT_MS));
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
                eq(backups.external, false),
                isNull(backups.resourceId),
            ),
        );
}

/**
 * Stops external backups of volumes a resource backs up now: two would archive one database. What
 * they have stays until someone deletes it, since whoever set the resource up may not reach them.
 */
async function handOver(db: Database, clusterId: string) {
    const other = alias(backups, "other");

    await db
        .update(backups)
        .set({ enabled: false, problem: null })
        .where(
            and(
                eq(backups.clusterId, clusterId),
                eq(backups.enabled, true),
                eq(backups.external, true),
                exists(
                    db
                        .select({ id: other.id })
                        .from(other)
                        .where(
                            and(
                                eq(other.clusterId, clusterId),
                                eq(other.enabled, true),
                                eq(other.external, false),
                                eq(other.dockerVolume, backups.dockerVolume),
                            ),
                        ),
                ),
            ),
        );
}

/**
 * Follows the services of volumes no resource has, as `refreshResources` does for the others.
 * Returns why some can't go on as they were set up.
 */
async function refreshExternal(
    db: Database,
    uc: UcClient,
    external: Backup[],
    signal: AbortSignal,
) {
    const problems = new Map<string, string>();

    if (!external.length) return problems;

    const live = await clusterVolumes(uc, bounded(signal, 30_000)).catch((error: Error) => {
        // Everything else on the cluster goes on.
        signal.throwIfAborted();
        console.error("Looking up the services of external volumes failed:", error);

        return null;
    });

    if (!live) {
        // They go on as they were, so one that stopped doesn't start copying a database's files.
        for (const { id, kind, problem } of external)
            if (kind === "volume" && problem) problems.set(id, problem);

        return problems;
    }

    for (const backup of external) {
        const found = live.get(backup.dockerVolume);

        // Without a service, nothing says what's in it, so it stays what it was.
        if (!found?.usedBy) continue;

        if (found.unsupported) problems.set(backup.id, found.unsupported);
        else if (found.kind !== backup.kind)
            problems.set(
                backup.id,
                "The volume is used for something else now. Set up its backups again.",
            );
        else if (found.service !== backup.service) {
            // The plan is made from this row.
            backup.service = found.service;
            await db
                .update(backups)
                .set({ service: found.service })
                .where(eq(backups.id, backup.id));
        }
    }

    return problems;
}

/**
 * Follows each resource's moves and deploys, so a backup finds its service and restores its latest
 * settings. Returns why some can't go on as they were set up.
 */
async function refreshResources(db: Database, clusterId: string) {
    const rows = await db
        .select({
            backup: backups,
            resource: resources,
            preview: sql<boolean>`${environments.pullRequest} is not null`,
        })
        .from(backups)
        .innerJoin(resources, eq(resources.id, backups.resourceId))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .where(and(eq(backups.clusterId, clusterId), eq(backups.enabled, true)));

    const problems = new Map<string, string>();

    const deployed = await deployedInputs(
        db,
        rows.map(({ resource }) => resource.id),
    );

    const parsed = new Map<string, BackupVolume[]>();

    for (const { resource, preview } of rows)
        if (!parsed.has(resource.id))
            parsed.set(resource.id, backupVolumes(resource, preview, deployed.get(resource.id)));

    // A volume dropped from the Compose file is still on the machine, and may be another's by now.
    const dropped = new Set<string>();

    for (const { backup, resource } of rows) {
        const volumes = parsed.get(resource.id) ?? [];

        if (volumes.some(({ name }) => name === backup.volume)) continue;

        dropped.add(backup.id);
        parsed.set(resource.id, [
            ...volumes,
            {
                name: backup.volume,
                dockerVolume: backup.dockerVolume,
                kind: backup.kind,
                service: backup.service,
                unsupported: null,
            },
        ]);
    }

    const volumesOf = await refuseShared(db, clusterId, parsed);

    for (const { backup, resource } of rows) {
        const inputs = deployed.get(resource.id);
        const found = volumesOf.get(resource.id)?.find(({ name }) => name === backup.volume);

        if (found?.unsupported) problems.set(backup.id, found.unsupported);
        else if (found && found.kind !== backup.kind)
            problems.set(
                backup.id,
                "The volume is used for something else now. Set up its backups again.",
            );

        const next = {
            projectId: resource.projectId,
            environmentId: resource.environmentId,
            dockerVolume: found?.dockerVolume ?? backup.dockerVolume,
            service: found?.service ?? backup.service,
            // Only a Compose file that has the volume can start on its files.
            resource:
                resource.spec && !dropped.has(backup.id)
                    ? packResource(resource, inputs)
                    : backup.resource,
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

/**
 * The resource each run of a database was made of. Clowder may only hear of one after a later
 * deploy, and a newer Postgres can't open its files.
 */
async function resourcesOf(db: Database, backup: Backup, runs: Run[]) {
    const history =
        backup.resourceId && runs.length
            ? await db
                  .select({ id: deployments.id, finishedAt: deployments.finishedAt })
                  .from(deployments)
                  .where(
                      and(
                          eq(deployments.resourceId, backup.resourceId),
                          eq(deployments.name, "DeployResource"),
                          eq(deployments.status, "ready"),
                          isNotNull(deployments.finishedAt),
                      ),
                  )
                  .orderBy(...liveDeploymentFirst)
            : [];

    const earlier = new Map(
        runs.flatMap((run) => {
            const then =
                history.find(({ finishedAt }) => finishedAt! <= run.startedAt) ?? history.at(-1);

            return then && then !== history[0] ? [[run.id, then.id]] : [];
        }),
    );

    const rows = earlier.size
        ? await db
              .select({
                  id: deployments.id,
                  spec: deployments.spec,
                  env: resourceDeploymentInputs.env,
              })
              .from(deployments)
              .innerJoin(
                  resourceDeploymentInputs,
                  eq(resourceDeploymentInputs.deploymentId, deployments.id),
              )
              .where(inArray(deployments.id, [...new Set(earlier.values())]))
        : [];

    const latest = v.parse(backupResource, JSON.parse(backup.resource));

    const packed = new Map(
        rows.map(({ id, spec, env }) => [
            id,
            JSON.stringify({
                ...latest,
                spec: spec ?? latest.spec,
                // Ones that can't be decrypted stay so: another deploy's may not fit its files.
                settings: { ...latest.settings, env: env ?? { unreadable: "" } },
            }),
        ]),
    );

    return (run: Run) => packed.get(earlier.get(run.id) ?? "") ?? backup.resource;
}

/** Stores what an agent did for a backup it still makes. */
async function saveState(
    db: Database,
    backup: Backup,
    machineId: string,
    state: BackupState,
    nextAt: Date | undefined,
    request: string | undefined,
) {
    await saveRuns(db, backup, machineId, state);

    const next = {
        storedBytes: state.storedBytes,
        nextAt: nextAt ?? backup.nextAt,
        pitrFrom: state.pitrFrom ?? null,
        pitrTo: state.pitrTo ?? null,
    };

    // SAFETY: Object.keys returns exactly the keys of this literal.
    const keys = Object.keys(next) as (keyof typeof next)[];

    // By value, since most are dates. Most syncs find nothing new.
    if (keys.some((key) => next[key]?.valueOf() !== backup[key]?.valueOf()))
        await db.update(backups).set(next).where(eq(backups.id, backup.id));

    // Kept until its run is over: the agent starts an interrupted one again from it.
    if (
        request &&
        state.request === request &&
        !state.runs?.some(({ status }) => status === "running")
    )
        await db
            .update(backups)
            .set({ request: null })
            .where(and(eq(backups.id, backup.id), eq(backups.request, request)));
}

/** Stores how a backup that leaves a machine ended. The times it can be restored to stay as they were. */
async function saveLeavingState(
    db: Database,
    backup: Backup,
    machineId: string,
    state: BackupState,
) {
    await saveRuns(db, backup, machineId, state);

    // Clowder may only hear of its oldest backup now. One someone deleted is due already.
    await db
        .update(backups)
        .set({ expiresAt: sql`greatest(${backups.expiresAt}, ${keptUntil})` })
        .where(and(eq(backups.id, backup.id), gt(backups.expiresAt, new Date())));
}

async function saveRuns(
    db: Database,
    backup: Backup,
    machineId: string,
    { runs, snapshots }: BackupState,
) {
    const backupId = backup.id;
    // The agent starts an interrupted one over, so it's neither a backup nor a failure.
    const interrupted = (runs ?? []).flatMap((run) => (run.interrupted ? [run.id] : []));

    const reported = (runs ?? []).map(({ id }) => id);

    // Finished ones never change, and a year of hourly ones wouldn't fit in one statement.
    const stored = new Set(
        (
            await db
                .select({ id: backupRuns.id })
                .from(backupRuns)
                .where(
                    and(
                        sql`${backupRuns.id} = any(${sql.param(reported)}::text[])`,
                        eq(backupRuns.backupId, backupId),
                        ne(backupRuns.status, "running"),
                    ),
                )
        ).map(({ id }) => id),
    );

    const kept = (runs ?? []).filter((run) => !run.interrupted && !stored.has(run.id));

    if (interrupted.length) await db.delete(backupRuns).where(inArray(backupRuns.id, interrupted));

    const resourceOf = backup.kind !== "volume" ? await resourcesOf(db, backup, kept) : null;

    for (let next = kept.splice(0, 1000); next.length; next = kept.splice(0, 1000))
        await db
            .insert(backupRuns)
            .values(
                next.map((run) => ({
                    ...runColumns(backupId, machineId, run),
                    resource: resourceOf?.(run) ?? null,
                })),
            )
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
                    expired: sql`excluded.expired`,
                    expiredAt: sql`excluded.expired_at`,
                },
                setWhere: eq(backupRuns.status, "running"),
            });

    const expired = (runs ?? []).flatMap((run) => (run.expired ? [run.id] : []));

    // Without the list of what's left in the bucket, because it doesn't fit.
    if (!snapshots?.length && expired.length)
        await db
            .update(backupRuns)
            .set({ expired: true, expiredAt: new Date() })
            .where(
                and(
                    eq(backupRuns.backupId, backupId),
                    eq(backupRuns.expired, false),
                    sql`${backupRuns.id} = any(${sql.param(expired)}::text[])`,
                ),
            );

    if (snapshots?.length)
        await db
            .update(backupRuns)
            .set({
                expired: sql`not ${backupRuns.expired}`,
                expiredAt: sql`case when ${backupRuns.expired} then null else now() end`,
            })
            .where(
                and(
                    eq(backupRuns.backupId, backupId),
                    eq(backupRuns.status, "completed"),
                    sql`${backupRuns.expired} = (${backupRuns.snapshot} = any(${sql.param(snapshots)}::text[]))`,
                ),
            );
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
        source: run.source ? { ...run.source, system: run.system } : null,
        expired: run.expired,
        expiredAt: run.expired ? new Date() : null,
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
    // Avoid opening a row-locking write transaction on every sync pass when nothing changed.
    const [current] = await db.select().from(backups).where(eq(backups.id, backupId)).limit(1);

    if (!current?.enabled) return;

    const preview =
        found ??
        backupProblem(
            current,
            await db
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

    if (preview === current.problem) return;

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
