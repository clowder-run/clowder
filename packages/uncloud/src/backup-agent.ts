import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { BackupKeep, BackupKind, BackupSource } from "@clowder/db/schema/index";
import * as v from "valibot";
import { parseDocument } from "yaml";
import template from "../../../internal/backups/compose.yaml?raw";
import { deployCompose, followDeployment } from "./deploy-compose";
import { UcApiError, unwrap, type UcClient } from "./index";

export const BACKUP_AGENT_SERVICE = "clowder-backup-agent";

/** Where one backup lives in S3, and the key that encrypts it. */
export type BackupStorage = {
    endpoint: string;
    region: string;
    pathStyle: boolean;
    bucket: string;
    prefix: string;
    accessKey: string;
    secretKey: string;
    key: string;
};

/** Everything one machine's agent does; the Go side is `apps/backup-agent/plan.go`. */
export type BackupPlan = {
    backups: {
        id: string;
        kind: BackupKind;
        storage: BackupStorage;
        volume: string;
        service?: string;
        /** The database its bucket has a backup of. */
        system?: string;
        schedule: { cron: string; timeZone: string };
        keep: BackupKeep & { days: number };
        pitr: boolean;
        request?: string;
    }[];
    restores: {
        id: string;
        kind: BackupKind;
        storage: BackupStorage;
        volume: string;
        snapshot?: string;
        target?: string;
        source?: BackupSource;
    }[];
    /** Backups the machine has to let go of, until it says it did. */
    leaving?: string[];
};

const time = v.pipe(
    v.string(),
    v.isoTimestamp(),
    v.transform((value) => new Date(value)),
);

const runStatus = v.picklist(["running", "completed", "failed"]);

const statusSchema = v.object({
    /** The SHA-256 of the plan it follows. */
    plan: v.string(),
    /** The plan's newer fields and kinds it knows; one of another version refuses the rest. */
    accepts: v.optional(v.array(v.string()), []),
    /** When each backup's schedule wants it to run again; in the past when that's overdue. */
    next: v.record(v.string(), time),
    backups: v.record(
        v.string(),
        v.object({
            runs: v.nullable(
                v.array(
                    v.object({
                        id: v.string(),
                        trigger: v.picklist(["schedule", "manual"]),
                        kind: v.picklist(["full", "delta", "snapshot"]),
                        status: v.picklist([...runStatus.options, "stopped"]),
                        startedAt: time,
                        finishedAt: v.optional(time),
                        snapshot: v.optional(v.string()),
                        addedBytes: v.number(),
                        error: v.optional(v.string()),
                        source: v.optional(
                            v.object({
                                image: v.string(),
                                mount: v.string(),
                                data: v.string(),
                                owner: v.string(),
                                options: v.optional(v.array(v.string())),
                            }),
                        ),
                        system: v.optional(v.string()),
                        interrupted: v.optional(v.boolean(), false),
                        /** Got too old and left the bucket. */
                        expired: v.optional(v.boolean(), false),
                    }),
                ),
            ),
            /** Every backup its bucket still has. */
            snapshots: v.nullish(v.array(v.string()), []),
            request: v.optional(v.string()),
            storedBytes: v.number(),
            pitrFrom: v.optional(time),
            pitrTo: v.optional(time),
            pitrError: v.optional(v.string()),
            /** Another database took this one's place. */
            replaced: v.optional(v.boolean(), false),
            /** Nothing runs or writes to its bucket anymore, since it left the plan. */
            released: v.optional(v.boolean(), false),
            /** Only has the latest runs, since not all of them fit. */
            partial: v.optional(v.boolean(), false),
        }),
    ),
    restores: v.record(
        v.string(),
        v.object({
            status: runStatus,
            finishedAt: v.optional(time),
            error: v.optional(v.string()),
            /** Its volume was empty, so what's in it now is the restore's. */
            checked: v.optional(v.boolean(), false),
        }),
    ),
});

export type BackupStatus = v.InferOutput<typeof statusSchema>;

const container = v.object({
    Id: v.string(),
    Config: v.object({ Image: v.string() }),
    State: v.object({ Running: v.optional(v.boolean(), false) }),
});

/** The agent's containers by machine id; none when it was never deployed. */
export async function backupAgents(uc: UcClient, signal: AbortSignal) {
    const service = await unwrap(
        uc.GET("/api/v1/services/{id}", {
            params: { path: { id: BACKUP_AGENT_SERVICE } },
            signal,
        }),
    ).catch((error) => {
        if (error instanceof UcApiError && error.status === 404) return null;

        throw error;
    });

    const found = (service?.containers ?? []).map((entry) => {
        const { Id, Config, State } = v.parse(container, entry.container);

        return { machineId: entry.machineId, id: Id, image: Config.Image, running: State.Running };
    });

    // The last one of a machine counts, and a failed update leaves a stopped one beside the running.
    return new Map(
        found
            .toSorted((a, b) => Number(a.running) - Number(b.running))
            .map(({ machineId, ...agent }) => [machineId, agent]),
    );
}

/** Runs the agent on every machine, replacing one of another version. */
export async function deployBackupAgent(uc: UcClient, image: string, signal: AbortSignal) {
    const compose = parseDocument(template);

    compose.setIn(["services", BACKUP_AGENT_SERVICE, "image"], image);
    await deployCompose(uc, compose.toString(), signal, async () => {});
}

/** Starts the `stopped` agents and those missing on a machine, and leaves the ones at work alone. */
export async function completeBackupAgent(uc: UcClient, stopped: string[], signal: AbortSignal) {
    for (const agent of stopped)
        await unwrap(
            uc.POST("/api/v1/services/{id}/containers/{container}/actions", {
                params: { path: { id: BACKUP_AGENT_SERVICE, container: agent } },
                body: { action: "start" },
                signal,
            }),
        );

    await followDeployment(
        uc.stream.spreadService(BACKUP_AGENT_SERVICE, { signal }),
        signal,
        async () => {},
    );
}

async function run(
    uc: UcClient,
    agent: string,
    command: string[],
    stdin: string | undefined,
    signal: AbortSignal,
) {
    const { exitCode, stdout, stderr } = await unwrap(
        uc.POST("/api/v1/services/{id}/containers/{container}/exec", {
            params: { path: { id: BACKUP_AGENT_SERVICE, container: agent } },
            body: { command: ["clowder-backup", ...command], stdin },
            signal,
        }),
    );

    // Its errors never hold values from the plan.
    if (exitCode !== 0) throw new Error(`The backup agent said: ${stderr.trim()}`);

    return stdout;
}

/** What the agent did, or with a backup only that one, of which more runs fit. */
export async function backupStatus(
    uc: UcClient,
    agent: string,
    signal: AbortSignal,
    backupId?: string,
): Promise<BackupStatus> {
    const command = backupId ? ["status", backupId] : ["status"];
    const packed = await run(uc, agent, command, undefined, signal);

    return v.parse(
        statusSchema,
        JSON.parse(gunzipSync(Buffer.from(packed, "base64")).toString("utf8")),
    );
}

/**
 * Hands the agent its plan and returns true, unless `current`, the hash it reported, says it
 * follows it already.
 */
export async function applyBackupPlan(
    uc: UcClient,
    agent: string,
    plan: BackupPlan,
    current: string,
    signal: AbortSignal,
) {
    const text = JSON.stringify(plan);

    if (createHash("sha256").update(text).digest("hex") === current) return false;

    await run(uc, agent, ["apply"], text, signal);

    return true;
}

/** The end of what a run printed, one line starting with its time after another. */
export const backupLog = (
    uc: UcClient,
    agent: string,
    { backupId, runId }: { backupId: string; runId: string },
    signal: AbortSignal,
) => run(uc, agent, ["logs", backupId, runId], undefined, signal);

/** Ends a run, once it's over. */
export const stopBackup = (
    uc: UcClient,
    agent: string,
    { backupId, runId }: { backupId: string; runId: string },
    signal: AbortSignal,
) => run(uc, agent, ["stop", backupId, runId], undefined, signal);
