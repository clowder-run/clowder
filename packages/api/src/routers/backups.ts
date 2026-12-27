import { randomBytes, randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { isCron } from "@clowder/config/cron";
import type { Database } from "@clowder/db";
import { ensureInternalProject } from "@clowder/db/initialization";
import {
    backupBuckets,
    backupRestores,
    backupRuns,
    backups,
    clusters,
    environments,
    projects,
    resources,
    s3Buckets,
    s3Connections,
} from "@clowder/db/schema/index";
import { resourceSlug } from "@clowder/db/slug";
import { s3BucketTarget, s3ExistingBucketName, s3Providers } from "@clowder/s3";
import { unwrap } from "@clowder/uncloud";
import { backupAgents, backupLog, stopBackup } from "@clowder/uncloud/backup-agent";
import { prefixName } from "@clowder/uncloud/compose";
import { queueBackupSync, queueBucketReconcile } from "@clowder/workflows/runtime";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../audit";
import { organizationProcedure, readyCluster, uncloudClient } from "..";
import { backupPrefix, dockerVolume, keptUntil, latestRuns, packResource } from "../backups/sync";
import { backupVolumes, deployedInputs, refuseShared } from "../backups/volumes";
import { composeResourceTypes } from "../databases";
import { isPreview } from "../environment-kind";
import {
    accessFor,
    assertEnvironmentAccess,
    canAccessEnvironment,
    hasScopeIn,
    scope,
    type Access,
} from "../scopes";
import { insertBucket } from "./buckets";

const id = v.pipe(v.string(), v.uuid());

const volumeInput = {
    projectId: id,
    resourceId: id,
    volume: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
};

const keepCount = v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000)));

const settingsInput = {
    bucketId: id,
    cron: v.pipe(
        v.string(),
        v.trim(),
        v.maxLength(100),
        v.check(isCron, "Enter a cron schedule of five fields, like 0 3 * * *."),
    ),
    timeZone: v.pipe(
        v.string(),
        v.maxLength(64),
        // The agent only knows zones by their exact names, and no offsets.
        v.regex(/^\p{L}/u, "Unknown time zone."),
        v.rawTransform(({ dataset, addIssue, NEVER }) => {
            try {
                return new Intl.DateTimeFormat("en", {
                    timeZone: dataset.value,
                }).resolvedOptions().timeZone;
            } catch {
                addIssue({ message: "Unknown time zone." });

                return NEVER;
            }
        }),
    ),
    keepDays: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(3650)),
    // What is kept past `keepDays`, except of Postgres: its log needs every backup it builds on.
    keep: v.optional(
        v.object({
            last: keepCount,
            hourly: keepCount,
            daily: keepCount,
            weekly: keepCount,
            monthly: keepCount,
            yearly: keepCount,
        }),
        {},
    ),
    pitr: v.optional(v.boolean(), true),
};

type Settings = v.InferOutput<v.ObjectSchema<typeof settingsInput, undefined>>;

type Transaction = Pick<Database, "select" | "selectDistinctOn" | "insert" | "update">;

const backupColumns = {
    id: backups.id,
    clusterId: backups.clusterId,
    resourceId: backups.resourceId,
    projectId: backups.projectId,
    environmentId: backups.environmentId,
    bucketId: backups.bucketId,
    bucket: s3Buckets.name,
    kind: backups.kind,
    volume: backups.volume,
    enabled: backups.enabled,
    cron: backups.cron,
    timeZone: backups.timeZone,
    keepDays: backups.keepDays,
    keep: backups.keep,
    nextAt: backups.nextAt,
    // Asked for by hand, and not over yet.
    requested: sql<boolean>`${backups.request} is not null`,
    pitr: backups.pitr,
    storedBytes: backups.storedBytes,
    pitrFrom: backups.pitrFrom,
    pitrTo: backups.pitrTo,
    problem: backups.problem,
    expiresAt: backups.expiresAt,
    createdAt: backups.createdAt,
};

const isRunning = sql<boolean>`exists (
    select 1 from ${backupRuns}
    where ${backupRuns.backupId} = ${backups.id} and ${backupRuns.status} = 'running'
)`;

/** A resource whose volumes can be backed up; with `lock`, until `tx` ends, against edits by another request. */
async function volumeOwner(
    tx: Pick<Database, "select">,
    organizationId: string,
    access: Access,
    input: { projectId: string; resourceId: string },
    lock = false,
) {
    const query = tx
        .select({ resource: resources, clusterId: clusters.id, kind: clusters.kind })
        .from(resources)
        .innerJoin(projects, eq(projects.id, resources.projectId))
        .innerJoin(clusters, eq(clusters.id, projects.clusterId))
        .where(
            and(
                eq(resources.id, input.resourceId),
                eq(resources.projectId, input.projectId),
                sql`${projects.isInternal} is not true`,
                eq(clusters.organizationId, organizationId),
            ),
        );

    const [row] = await (lock ? query.for("update", { of: resources }) : query);

    if (!row) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

    assertEnvironmentAccess(access, row.resource.projectId, row.resource.environmentId);

    return row;
}

const latestFirst = [desc(backups.enabled), desc(backups.createdAt)] as const;

/** Sets up a volume's backups, or changes them. Another bucket starts over there. */
async function saveBackup(
    tx: Transaction,
    organizationId: string,
    access: Access,
    {
        projectId,
        resourceId,
        volume: name,
    }: { projectId: string; resourceId: string; volume: string },
    { bucketId, ...settings }: Settings,
) {
    const { resource, clusterId, kind } = await volumeOwner(
        tx,
        organizationId,
        access,
        { projectId, resourceId },
        true,
    );

    if (kind !== "uncloud")
        throw new ORPCError("PRECONDITION_FAILED", {
            message: "Backups aren't available on Kubernetes clusters yet.",
        });

    const deployed = (await deployedInputs(tx, [resource.id])).get(resource.id);

    const found = backupVolumes(
        resource,
        await isPreview(tx, resource.environmentId),
        deployed,
    ).filter((item) => item.name === name);

    const volume = (await refuseShared(tx, clusterId, new Map([[resource.id, found]]))).get(
        resource.id,
    )?.[0];

    if (!volume)
        throw new ORPCError("BAD_REQUEST", {
            message: `"${resource.name}" has no deployed volume "${name}". Deploy it first.`,
        });

    if (volume.unsupported) throw new ORPCError("BAD_REQUEST", { message: volume.unsupported });

    const [bucket] = await tx
        .select({ id: backupBuckets.resourceId, status: s3Buckets.status })
        .from(backupBuckets)
        .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backupBuckets.resourceId))
        .where(and(eq(backupBuckets.resourceId, bucketId), eq(backupBuckets.clusterId, clusterId)))
        .for("share", { of: s3Buckets });

    if (!bucket || bucket.status === "deleting")
        throw new ORPCError("NOT_FOUND", { message: "Backup bucket not found." });

    const earlier = await tx
        .select()
        .from(backups)
        .where(and(eq(backups.resourceId, resourceId), eq(backups.volume, name)))
        .orderBy(...latestFirst);

    const current = earlier.find((backup) => backup.enabled);

    const next = {
        ...settings,
        pitr: volume.kind === "postgres" && settings.pitr,
        keep: volume.kind === "postgres" ? {} : settings.keep,
        dockerVolume: volume.dockerVolume,
        service: volume.service,
        projectId: resource.projectId,
        environmentId: resource.environmentId,
        resource: packResource(resource, deployed),
    };

    // What the volume already has there goes on, turned off or not.
    const same = earlier.find(
        (backup) =>
            backup.bucketId === bucketId && backup.kind === volume.kind && !backup.expiresAt,
    );

    if (current && current.id !== same?.id)
        await tx
            .update(backups)
            .set({
                enabled: false,
                problem: null,
                expiresAt: keptUntil,
            })
            .where(eq(backups.id, current.id));

    const backupId = same?.id ?? randomUUID();

    if (same)
        await tx
            .update(backups)
            .set({
                ...next,
                enabled: true,
                // It can't have been missed while it was off.
                ...(!same.enabled && { nextAt: new Date() }),
            })
            .where(eq(backups.id, same.id));
    else
        await tx.insert(backups).values({
            ...next,
            id: backupId,
            clusterId,
            bucketId,
            resourceId,
            kind: volume.kind,
            volume: name,
            key: randomBytes(32).toString("hex"),
        });

    return { id: backupId, clusterId };
}

/** A backup of the organization the caller may reach, whether or not its resource still exists. */
async function loadBackup(
    db: Pick<Database, "select">,
    organizationId: string,
    access: Access,
    backupId: string,
) {
    const [row] = await db
        .select({
            backup: backups,
            bucket: s3Buckets,
            connection: s3Connections,
            moved: { projectId: resources.projectId, environmentId: resources.environmentId },
        })
        .from(backups)
        .leftJoin(resources, eq(resources.id, backups.resourceId))
        .innerJoin(clusters, eq(clusters.id, backups.clusterId))
        .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backups.bucketId))
        .innerJoin(s3Connections, eq(s3Connections.id, s3Buckets.connectionId))
        .where(and(eq(backups.id, backupId), eq(clusters.organizationId, organizationId)));

    // Where its resource is now, which the last sync may not have seen.
    const backup = row && { ...row.backup, ...row.moved };

    if (!backup || !canReach(access, backup))
        throw new ORPCError("NOT_FOUND", { message: "Backup not found." });

    return { ...row, backup };
}

/** One whose project is gone is only for those who reach every project. */
function canReach(
    access: Access,
    { projectId, environmentId }: { projectId: string | null; environmentId: string | null },
) {
    return projectId && environmentId
        ? canAccessEnvironment(access, projectId, environmentId)
        : access.targets.scope === "all";
}

const clusterBuckets = (db: Pick<Database, "select">, clusterId: string) =>
    db
        .select({
            id: backupBuckets.resourceId,
            name: s3Buckets.name,
            isDefault: backupBuckets.isDefault,
            status: s3Buckets.status,
            error: s3Buckets.error,
            connection: s3Connections.name,
            provider: s3Connections.provider,
        })
        .from(backupBuckets)
        .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backupBuckets.resourceId))
        .innerJoin(s3Connections, eq(s3Connections.id, s3Buckets.connectionId))
        .where(eq(backupBuckets.clusterId, clusterId))
        .orderBy(desc(backupBuckets.isDefault), asc(s3Buckets.createdAt));

/** A cluster's backup bucket, locked. */
async function lockBucket(
    tx: Pick<Database, "select">,
    organizationId: string,
    { clusterId, bucketId }: { clusterId: string; bucketId: string },
) {
    const [row] = await tx
        .select({ bucket: s3Buckets, isDefault: backupBuckets.isDefault })
        .from(backupBuckets)
        .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backupBuckets.resourceId))
        .innerJoin(clusters, eq(clusters.id, backupBuckets.clusterId))
        .where(
            and(
                eq(backupBuckets.resourceId, bucketId),
                eq(backupBuckets.clusterId, clusterId),
                eq(clusters.organizationId, organizationId),
            ),
        )
        .for("update", { of: s3Buckets });

    if (!row) throw new ORPCError("NOT_FOUND", { message: "Backup bucket not found." });

    return row;
}

/** The agent that made a backup, which has its log and can stop it. */
async function runAgent(
    db: Database,
    organizationId: string,
    access: Access,
    { backupId, runId }: { backupId: string; runId: string },
    signal: AbortSignal | undefined,
) {
    const { backup } = await loadBackup(db, organizationId, access, backupId);

    const [run] = await db
        .select({ machineId: backupRuns.machineId })
        .from(backupRuns)
        .where(and(eq(backupRuns.id, runId), eq(backupRuns.backupId, backupId)));

    if (!run) throw new ORPCError("NOT_FOUND", { message: "Backup not found." });

    const uc = uncloudClient(await readyCluster(db, organizationId, backup.clusterId));
    const bounded = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);

    const agents = await backupAgents(uc, bounded).catch((error: Error) => {
        throw new ORPCError("BAD_GATEWAY", { message: error.message, cause: error });
    });

    const agent = run.machineId ? agents.get(run.machineId) : undefined;

    if (!agent?.running)
        throw new ORPCError("PRECONDITION_FAILED", {
            message: "The backup agent that made this backup isn't running.",
        });

    return { backup, uc, agent: agent.id, signal: bounded };
}

const runInput = v.object({ backupId: id, runId: v.pipe(v.string(), v.maxLength(64)) });

const bucketInput = v.object({ clusterId: id, bucketId: id });

const backupInput = v.object({ backupId: id });

export const backupsRouter = {
    // What a volume's Backups tab shows. Without a volume, it's the one a database keeps its data in.
    get: organizationProcedure
        .meta(scope("volumes", "read"))
        .input(v.object({ ...volumeInput, volume: v.optional(volumeInput.volume) }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { resource, clusterId } = await volumeOwner(db, organizationId, access, input);

            const found = backupVolumes(
                resource,
                await isPreview(db, resource.environmentId),
                (await deployedInputs(db, [resource.id])).get(resource.id),
            ).filter(({ name, kind }) =>
                input.volume === undefined ? kind !== "volume" : name === input.volume,
            );

            const volume =
                (await refuseShared(db, clusterId, new Map([[resource.id, found]]))).get(
                    resource.id,
                )?.[0] ?? null;

            const buckets = await clusterBuckets(db, clusterId);

            if (!volume) return { clusterId, volume, buckets, backups: [], runs: [], restores: [] };

            const rows = await db
                .select(backupColumns)
                .from(backups)
                .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backups.bucketId))
                .where(and(eq(backups.resourceId, resource.id), eq(backups.volume, volume.name)))
                .orderBy(...latestFirst);

            const ids = rows.map((backup) => backup.id);

            const runs = (completed: boolean, limit: number) =>
                db
                    .select({
                        id: backupRuns.id,
                        backupId: backupRuns.backupId,
                        trigger: backupRuns.trigger,
                        kind: backupRuns.kind,
                        status: backupRuns.status,
                        startedAt: backupRuns.startedAt,
                        finishedAt: backupRuns.finishedAt,
                        addedBytes: backupRuns.addedBytes,
                        error: backupRuns.error,
                    })
                    .from(backupRuns)
                    .where(
                        and(
                            inArray(backupRuns.backupId, ids),
                            eq(backupRuns.expired, false),
                            (completed ? eq : ne)(backupRuns.status, "completed"),
                        ),
                    )
                    .orderBy(desc(backupRuns.startedAt))
                    .limit(limit);

            // Apart, so failures never push out what can be restored.
            // shortcut: 2,000 is 83 days of hourly backups; page through them if anyone keeps more.
            const [made, others, restores] = await Promise.all([
                runs(true, 2000),
                runs(false, 50),
                db
                    .select({
                        id: backupRestores.id,
                        name: backupRestores.name,
                        status: backupRestores.status,
                        error: backupRestores.error,
                        resourceId: backupRestores.resourceId,
                        createdAt: backupRestores.createdAt,
                    })
                    .from(backupRestores)
                    .where(inArray(backupRestores.backupId, ids))
                    .orderBy(desc(backupRestores.createdAt))
                    .limit(5),
            ]);

            return {
                clusterId,
                volume,
                buckets,
                backups: rows,
                runs: [...made, ...others].toSorted(
                    (a, b) => b.startedAt.getTime() - a.startedAt.getTime(),
                ),
                restores,
            };
        }),

    // Which of an environment's volumes are being backed up or fail to, for the canvas.
    active: organizationProcedure
        .meta(scope("volumes", "read"))
        .input(v.object({ projectId: id, environmentId: id }))
        .handler(({ context: { access, db, organizationId }, input }) => {
            assertEnvironmentAccess(access, input.projectId, input.environmentId);

            return db
                .select({
                    resourceId: backups.resourceId,
                    volume: backups.volume,
                    problem: backups.problem,
                    running: isRunning,
                })
                .from(backups)
                .innerJoin(clusters, eq(clusters.id, backups.clusterId))
                .innerJoin(resources, eq(resources.id, backups.resourceId))
                .where(
                    and(
                        eq(resources.projectId, input.projectId),
                        eq(resources.environmentId, input.environmentId),
                        eq(backups.enabled, true),
                        eq(clusters.organizationId, organizationId),
                    ),
                );
        }),

    save: organizationProcedure
        .meta(scope("volumes", "write"))
        .meta(audit("backup.save", "resource", ["volume", "cron", "keepDays", "pitr"]))
        .input(v.object({ ...volumeInput, ...settingsInput }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { projectId, resourceId, volume, ...settings } = input;

            const saved = await db.transaction((tx) =>
                saveBackup(tx, organizationId, access, { projectId, resourceId, volume }, settings),
            );

            await queueBackupSync(saved.clusterId).catch(() => {});

            return { id: saved.id };
        }),

    // The cluster page's bulk setup: the same settings for every volume picked, or none at all.
    saveMany: organizationProcedure
        .meta(scope("volumes", "write"))
        .meta(audit("backup.save_many", "cluster", ["cron", "keepDays"]))
        .input(
            v.object({
                clusterId: id,
                volumes: v.pipe(
                    v.array(v.object(volumeInput)),
                    v.minLength(1, "Pick at least one volume."),
                    v.maxLength(500),
                ),
                ...settingsInput,
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { clusterId, volumes, ...settings } = input;

            // In one order, so two of these never wait for each other.
            const ordered = volumes.toSorted((a, b) =>
                `${a.resourceId}/${a.volume}`.localeCompare(`${b.resourceId}/${b.volume}`),
            );

            await db.transaction(async (tx) => {
                for (const volume of ordered) {
                    const saved = await saveBackup(tx, organizationId, access, volume, settings);

                    if (saved.clusterId !== clusterId)
                        throw new ORPCError("BAD_REQUEST", {
                            message: "Every volume has to be on this cluster.",
                        });
                }
            });

            await queueBackupSync(clusterId).catch(() => {});

            return { saved: ordered.length };
        }),

    run: organizationProcedure
        .meta(scope("volumes", "write"))
        .meta(audit("backup.run", "resource", ["backupId"]))
        .input(backupInput)
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { backup } = await loadBackup(db, organizationId, access, input.backupId);

            if (!backup.enabled)
                throw new ORPCError("BAD_REQUEST", { message: "This backup is turned off." });

            await db
                .update(backups)
                .set({ request: randomUUID() })
                .where(eq(backups.id, backup.id));
            await queueBackupSync(backup.clusterId).catch(() => {});

            return { id: backup.id };
        }),

    // What a backup printed so far, for as long as its machine keeps it.
    logs: organizationProcedure
        .meta(scope("volumes", "read"))
        .input(runInput)
        .handler(async ({ context: { access, db, organizationId }, input, signal }) => {
            const found = await runAgent(db, organizationId, access, input, signal);

            return backupLog(found.uc, found.agent, input, found.signal).catch((error: Error) => {
                throw new ORPCError("BAD_GATEWAY", { message: error.message, cause: error });
            });
        }),

    stop: organizationProcedure
        .meta(scope("volumes", "write"))
        .meta(audit("backup.stop", "resource", ["backupId", "runId"]))
        .input(runInput)
        .handler(async ({ context: { access, db, organizationId }, input, signal }) => {
            const found = await runAgent(db, organizationId, access, input, signal);

            await stopBackup(found.uc, found.agent, input, found.signal).catch((error: Error) => {
                throw new ORPCError("BAD_GATEWAY", { message: error.message, cause: error });
            });
            await queueBackupSync(found.backup.clusterId).catch(() => {});

            return { id: input.runId };
        }),

    // Stops new backups. The ones it has stay until someone deletes them.
    turnOff: organizationProcedure
        .meta(scope("volumes", "write"))
        .meta(audit("backup.turn_off", "resource", ["backupId"]))
        .input(backupInput)
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { backup } = await loadBackup(db, organizationId, access, input.backupId);

            await db
                .update(backups)
                .set({ enabled: false, problem: null })
                .where(and(eq(backups.id, backup.id), eq(backups.enabled, true)));
            await queueBackupSync(backup.clusterId).catch(() => {});

            return { id: backup.id };
        }),

    // Deletes everything a turned-off backup has in its bucket.
    remove: organizationProcedure
        .meta(scope("volumes", "write"))
        .meta(audit("backup.delete", "resource", ["backupId"]))
        .input(backupInput)
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { backup } = await loadBackup(db, organizationId, access, input.backupId);

            const [removed] = await db
                .update(backups)
                .set({ expiresAt: new Date() })
                .where(and(eq(backups.id, backup.id), eq(backups.enabled, false)))
                .returning({ id: backups.id });

            if (!removed)
                throw new ORPCError("CONFLICT", { message: "Turn the backup off first." });

            await queueBackupSync(backup.clusterId).catch(() => {});

            return { id: backup.id };
        }),

    // Always into a new volume, never over data.
    restore: organizationProcedure
        .meta(scope("volumes", "write"))
        .meta(audit("backup.restore", "resource", ["backupId", "runId", "target", "name"]))
        .input(
            v.object({
                backupId: id,
                runId: v.optional(v.pipe(v.string(), v.maxLength(64))),
                target: v.optional(
                    v.pipe(
                        v.string(),
                        v.isoTimestamp(),
                        v.transform((value) => new Date(value)),
                    ),
                ),
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { backup } = await loadBackup(db, organizationId, access, input.backupId);
            const { projectId, environmentId } = backup;

            // A minute ahead, so the restore is recorded, which keeps its files, before they're due.
            if (backup.expiresAt && backup.expiresAt.getTime() < Date.now() + 60_000)
                throw new ORPCError("CONFLICT", {
                    message: "This backup has expired and is being deleted.",
                });

            if (!projectId || !environmentId)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message:
                        "The environment it was in is gone. Restore it by hand with its recovery key.",
                });

            const place = { projectId, environmentId };

            if (!hasScopeIn(access, { domain: "resources", action: "write" }, place))
                throw new ORPCError("FORBIDDEN", {
                    message: "You can't create resources in this environment.",
                });

            // A database starts right away.
            if (
                backup.kind !== "volume" &&
                !hasScopeIn(access, { domain: "resources", action: "deploy" }, place)
            )
                throw new ORPCError("FORBIDDEN", {
                    message: "You can't deploy resources in this environment.",
                });

            if (input.target) {
                const { pitrFrom, pitrTo } = backup;

                if (!pitrFrom || !pitrTo || input.target < pitrFrom || input.target > pitrTo)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "There is no log to restore to that time.",
                    });
            } else {
                const [run] = await db
                    .select({ id: backupRuns.id })
                    .from(backupRuns)
                    .where(
                        and(
                            eq(backupRuns.id, input.runId ?? ""),
                            eq(backupRuns.backupId, backup.id),
                            eq(backupRuns.status, "completed"),
                            eq(backupRuns.expired, false),
                        ),
                    );

                if (!run) throw new ORPCError("NOT_FOUND", { message: "Backup not found." });
            }

            const uc = uncloudClient(await readyCluster(db, organizationId, backup.clusterId));
            const signal = AbortSignal.timeout(30_000);

            // Beside the original, or on any machine when that's gone.
            const [{ items: volumes }, { items: machines }] = await Promise.all([
                unwrap(uc.GET("/api/v1/volumes", { signal })),
                unwrap(
                    uc.GET("/api/v1/machines", { params: { query: { available: true } }, signal }),
                ),
            ]).catch((error: Error) => {
                throw new ORPCError("BAD_GATEWAY", { message: error.message, cause: error });
            });

            // Another machine may still have an old copy, so the one that made the backups goes first.
            const owner =
                backup.machineId ?? (await latestRuns(db, [backup.id])).machines.get(backup.id);

            const machine =
                machines.find((item) => item.id === owner)?.name ??
                volumes.find(
                    ({ volume }) => v.parse(dockerVolume, volume).Name === backup.dockerVolume,
                )?.machineName ??
                machines[0]?.name;

            if (!machine)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "None of the cluster's machines answers.",
                });

            const slug = resourceSlug(input.name);
            const name = backup.kind === "volume" ? slug : prefixName(backup.volume, slug);

            await unwrap(uc.POST("/api/v1/volumes", { body: { machine, name }, signal })).catch(
                (error: Error) => {
                    throw new ORPCError("BAD_GATEWAY", {
                        message: `Could not create the volume: ${error.message}`,
                        cause: error,
                    });
                },
            );

            const restoreId = randomUUID();

            await db.insert(backupRestores).values({
                id: restoreId,
                backupId: backup.id,
                runId: input.target ? null : input.runId,
                target: input.target,
                name: input.name,
                slug,
                dockerVolume: name,
                machine,
                projectId,
                environmentId,
            });
            await queueBackupSync(backup.clusterId).catch(() => {});

            return { id: restoreId };
        }),

    // Everything needed to restore without Clowder, except the S3 keys.
    recoveryKey: organizationProcedure
        .meta(scope("resources", "secrets"))
        .meta(audit("backup.reveal_key", "resource", ["backupId"]))
        .input(backupInput)
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { backup, bucket, connection } = await loadBackup(
                db,
                organizationId,
                access,
                input.backupId,
            );

            const target = s3BucketTarget(
                connection,
                bucket.resourceId,
                bucket.encryptedCredentials,
            );

            return {
                kind: backup.kind,
                endpoint: target.endpoint,
                region: target.region,
                forcePathStyle: target.forcePathStyle,
                bucket: bucket.name,
                prefix: backupPrefix(backup),
                key: backup.key,
            };
        }),

    // Every volume on a cluster and how it's backed up, for the cluster page.
    list: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(v.object({ clusterId: id }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            await readyCluster(db, organizationId, input.clusterId);

            const readable = (place: { projectId: string; environmentId: string }) =>
                hasScopeIn(access, { domain: "volumes", action: "read" }, place);

            const hour = sql`date_trunc('hour', ${backupRuns.startedAt})`;

            const [buckets, owners, saved, lastRuns, recentRuns] = await Promise.all([
                clusterBuckets(db, input.clusterId),
                db
                    .select({
                        resource: resources,
                        project: projects.name,
                        environment: environments.name,
                        preview: sql<boolean>`${environments.pullRequest} is not null`,
                    })
                    .from(resources)
                    .innerJoin(projects, eq(projects.id, resources.projectId))
                    .innerJoin(environments, eq(environments.id, resources.environmentId))
                    .where(
                        and(
                            eq(projects.clusterId, input.clusterId),
                            sql`${projects.isInternal} is not true`,
                            inArray(resources.type, composeResourceTypes),
                        ),
                    )
                    .orderBy(asc(projects.name), asc(resources.name)),
                db
                    .select({ ...backupColumns, running: isRunning })
                    .from(backups)
                    .innerJoin(s3Buckets, eq(s3Buckets.resourceId, backups.bucketId))
                    .where(eq(backups.clusterId, input.clusterId))
                    .orderBy(...latestFirst),
                db
                    .selectDistinctOn([backupRuns.backupId], {
                        id: backupRuns.id,
                        backupId: backupRuns.backupId,
                        startedAt: backupRuns.startedAt,
                    })
                    .from(backupRuns)
                    .innerJoin(backups, eq(backups.id, backupRuns.backupId))
                    .where(
                        and(
                            eq(backups.clusterId, input.clusterId),
                            eq(backupRuns.status, "completed"),
                            eq(backupRuns.expired, false),
                        ),
                    )
                    .orderBy(backupRuns.backupId, desc(backupRuns.startedAt)),
                // The last one of each hour that ended the same way, so running every minute
                // doesn't list thousands.
                db
                    .selectDistinctOn([backupRuns.backupId, hour, backupRuns.status], {
                        id: backupRuns.id,
                        backupId: backupRuns.backupId,
                        status: backupRuns.status,
                        startedAt: backupRuns.startedAt,
                        finishedAt: backupRuns.finishedAt,
                        addedBytes: backupRuns.addedBytes,
                        error: backupRuns.error,
                        expired: backupRuns.expired,
                        count: sql<number>`count(*) over (
                            partition by ${backupRuns.backupId}, ${hour}, ${backupRuns.status}
                        )::int`,
                    })
                    .from(backupRuns)
                    .innerJoin(backups, eq(backups.id, backupRuns.backupId))
                    .where(
                        and(
                            eq(backups.clusterId, input.clusterId),
                            eq(backups.enabled, true),
                            or(
                                gte(backupRuns.startedAt, new Date(Date.now() - 86_400_000)),
                                eq(backupRuns.status, "running"),
                            ),
                        ),
                    )
                    .orderBy(
                        backupRuns.backupId,
                        hour,
                        backupRuns.status,
                        desc(backupRuns.startedAt),
                    ),
            ]);

            const deployed = await deployedInputs(
                db,
                owners.map(({ resource }) => resource.id),
            );

            const lastBackup = new Map(lastRuns.map((run) => [run.backupId, run]));

            const found = await refuseShared(
                db,
                input.clusterId,
                new Map(
                    owners.map(({ resource, preview }) => [
                        resource.id,
                        backupVolumes(resource, preview, deployed.get(resource.id)),
                    ]),
                ),
            );

            const volumes = owners.flatMap(({ resource, project, environment }) =>
                readable(resource)
                    ? (found.get(resource.id) ?? []).map((volume) => {
                          // The one that runs, or the last one that did.
                          const latest = saved.find(
                              (item) =>
                                  item.resourceId === resource.id && item.volume === volume.name,
                          );

                          const backup = latest?.enabled ? latest : null;

                          return {
                              projectId: resource.projectId,
                              environmentId: resource.environmentId,
                              resourceId: resource.id,
                              resource: resource.name,
                              type: resource.type,
                              project,
                              environment,
                              volume: volume.name,
                              kind: volume.kind,
                              unsupported: volume.unsupported,
                              backup,
                              // How it was backed up before it was turned off.
                              previous: latest && !backup && !latest.expiresAt ? latest : null,
                              running: backup?.running ?? false,
                              lastBackupAt:
                                  backup && (lastBackup.get(backup.id)?.startedAt ?? null),
                              runs: backup
                                  ? recentRuns.filter((run) => run.backupId === backup.id)
                                  : [],
                          };
                      })
                    : [],
            );

            return {
                buckets: buckets.map((bucket) => {
                    const own = saved.filter((item) => item.bucketId === bucket.id);

                    return {
                        ...bucket,
                        providerName: s3Providers[bucket.provider].name,
                        usedBy: own.filter((item) => item.enabled).length,
                        storedBytes: own.reduce((total, item) => total + item.storedBytes, 0),
                    };
                }),
                volumes,
                // Backups of deleted resources, restorable until they expire.
                former: saved.flatMap((item) =>
                    !item.resourceId &&
                    canReach(accessFor(access.grants, { domain: "volumes", action: "read" }), item)
                        ? [
                              {
                                  ...item,
                                  lastBackupAt: lastBackup.get(item.id)?.startedAt ?? null,
                                  lastRunId: lastBackup.get(item.id)?.id ?? null,
                              },
                          ]
                        : [],
                ),
            };
        }),

    addBucket: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("backup_bucket.create", "cluster", ["bucket", "connectionId"]))
        .input(
            v.object({
                clusterId: id,
                connectionId: id,
                bucket: s3ExistingBucketName,
                managed: v.optional(v.boolean()),
                isDefault: v.optional(v.boolean(), false),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            // Refuses Kubernetes clusters.
            uncloudClient(await readyCluster(db, organizationId, input.clusterId));

            const resourceId = randomUUID();
            const requestedAt = new Date();

            await db.transaction(async (tx) => {
                // Locked for `ensureInternalProject`, and so only one bucket becomes the default.
                const [cluster] = await tx
                    .select({ id: clusters.id, name: clusters.name })
                    .from(clusters)
                    .where(eq(clusters.id, input.clusterId))
                    .for("update");

                if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

                const projectId = await ensureInternalProject(tx, cluster);

                await insertBucket(tx, organizationId, {
                    resourceId,
                    requestedAt,
                    projectId,
                    environmentId: projectId,
                    name: input.bucket,
                    connectionId: input.connectionId,
                    bucket: input.bucket,
                    managed: input.managed,
                });

                const others = await tx
                    .select({ id: backupBuckets.resourceId })
                    .from(backupBuckets)
                    .where(
                        and(
                            eq(backupBuckets.clusterId, cluster.id),
                            eq(backupBuckets.isDefault, true),
                        ),
                    );

                if (input.isDefault && others.length)
                    await tx
                        .update(backupBuckets)
                        .set({ isDefault: false })
                        .where(eq(backupBuckets.clusterId, cluster.id));

                await tx.insert(backupBuckets).values({
                    resourceId,
                    clusterId: cluster.id,
                    isDefault: input.isDefault || !others.length,
                });
            });

            await queueBucketReconcile(resourceId, requestedAt).catch(() => {});

            return { id: resourceId };
        }),

    setDefaultBucket: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("backup_bucket.set_default", "cluster", ["bucketId"]))
        .input(bucketInput)
        .handler(({ context: { db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                await lockBucket(tx, organizationId, input);
                await tx
                    .update(backupBuckets)
                    .set({ isDefault: false })
                    .where(
                        and(
                            eq(backupBuckets.clusterId, input.clusterId),
                            ne(backupBuckets.resourceId, input.bucketId),
                        ),
                    );
                await tx
                    .update(backupBuckets)
                    .set({ isDefault: true })
                    .where(eq(backupBuckets.resourceId, input.bucketId));

                return { id: input.bucketId };
            }),
        ),

    retryBucket: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("backup_bucket.retry", "cluster", ["bucketId"]))
        .input(bucketInput)
        .handler(async ({ context: { db, organizationId }, input }) => {
            const requestedAt = new Date();

            await db.transaction(async (tx) => {
                const { bucket } = await lockBucket(tx, organizationId, input);

                if (bucket.status !== "failed")
                    throw new ORPCError("CONFLICT", { message: "The bucket didn't fail." });

                await tx
                    .update(s3Buckets)
                    .set({ status: "provisioning", requestedAt, error: null })
                    .where(eq(s3Buckets.resourceId, bucket.resourceId));
            });
            await queueBucketReconcile(input.bucketId, requestedAt).catch(() => {});

            return { id: input.bucketId };
        }),

    // Forgets a bucket and the old backups in it, which stay at the provider.
    removeBucket: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("backup_bucket.delete", "cluster", ["bucketId"]))
        .input(bucketInput)
        .handler(async ({ context: { db, organizationId }, input }) => {
            const requestedAt = new Date();

            await db.transaction(async (tx) => {
                const { bucket, isDefault } = await lockBucket(tx, organizationId, input);

                if (bucket.status === "provisioning")
                    throw new ORPCError("CONFLICT", {
                        message: "Wait until the bucket is set up.",
                    });

                const [used] = await tx
                    .select({ total: count() })
                    .from(backups)
                    .leftJoin(
                        backupRestores,
                        and(
                            eq(backupRestores.backupId, backups.id),
                            eq(backupRestores.status, "running"),
                        ),
                    )
                    .where(
                        and(
                            eq(backups.bucketId, bucket.resourceId),
                            or(eq(backups.enabled, true), sql`${backupRestores.id} is not null`),
                        ),
                    );

                const [leaving] = await tx
                    .select({ total: count() })
                    .from(backups)
                    .where(
                        and(
                            eq(backups.bucketId, bucket.resourceId),
                            eq(backups.enabled, false),
                            isNotNull(backups.machineId),
                        ),
                    );

                if (!used?.total && leaving?.total)
                    throw new ORPCError("CONFLICT", {
                        message:
                            "A machine may still be working on a backup in this bucket. Try again in a minute, or bring the machine back if it's offline.",
                    });

                if (used?.total)
                    throw new ORPCError("CONFLICT", {
                        message: "Something is still backed up to this bucket. Move it first.",
                    });

                await tx.delete(backups).where(eq(backups.bucketId, bucket.resourceId));
                await tx
                    .update(s3Buckets)
                    .set({ status: "deleting", requestedAt, error: null })
                    .where(eq(s3Buckets.resourceId, bucket.resourceId));

                if (!isDefault) return;

                const [next] = (await clusterBuckets(tx, input.clusterId)).filter(
                    ({ id: other, status }) => other !== input.bucketId && status !== "deleting",
                );

                if (!next) return;

                await tx
                    .update(backupBuckets)
                    .set({ isDefault: false })
                    .where(eq(backupBuckets.resourceId, input.bucketId));
                await tx
                    .update(backupBuckets)
                    .set({ isDefault: true })
                    .where(eq(backupBuckets.resourceId, next.id));
            });
            await queueBucketReconcile(input.bucketId, requestedAt).catch(() => {});

            return { id: input.bucketId };
        }),
};
