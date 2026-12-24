import { databaseUrl } from "@clowder/config/env";
import { DrizzleJobStore } from "effect-mq/drizzle-postgres";
import type { JobStore } from "effect-mq";
import { PgClient } from "@effect/sql-pg";
import { type Effect, Layer, ManagedRuntime, Redacted } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import {
    jobAttempts,
    jobDedupe,
    jobFlowChildren,
    jobFlowOutbox,
    jobQueues,
    jobs,
    jobSchedules,
} from "./schema";

export const PgLive = Layer.suspend(() => PgClient.layer({ url: Redacted.make(databaseUrl()) }));

export const JobStoreLive: Layer.Layer<JobStore.JobStore, JobStore.JobStoreError | SqlError> =
    DrizzleJobStore.layer({
        jobs,
        attempts: jobAttempts,
        schedules: jobSchedules,
        queues: jobQueues,
        dedupe: jobDedupe,
        flowChildren: jobFlowChildren,
        flowOutbox: jobFlowOutbox,
        historyTtl: {
            completed: "1 day",
            failed: "30 days",
            cancelled: "7 days",
        },
    }).pipe(Layer.provide(PgLive));

type JobStoreRuntime = ManagedRuntime.ManagedRuntime<
    JobStore.JobStore,
    JobStore.JobStoreError | SqlError
>;

declare global {
    var __clowderJobStoreDispose: (() => Promise<void>) | undefined;
}

// Shared lazily-initialized runtime so enqueue, cancel, and notification calls reuse one pool.
let jobStoreRuntime: JobStoreRuntime | undefined;

let jobStoreRuntimeUrl: string | undefined;

function getJobStoreRuntime(): JobStoreRuntime {
    const url = databaseUrl();

    if (jobStoreRuntime && jobStoreRuntimeUrl !== url) {
        const previous = jobStoreRuntime;

        jobStoreRuntime = undefined;
        jobStoreRuntimeUrl = undefined;
        void previous.dispose().catch(() => {});
    }

    if (!jobStoreRuntime) {
        jobStoreRuntime = ManagedRuntime.make(JobStoreLive);
        jobStoreRuntimeUrl = url;
        globalThis.__clowderJobStoreDispose = disposeJobStoreRuntime;
    }

    return jobStoreRuntime;
}

export async function runWithJobStore<A, E>(
    effect: Effect.Effect<A, E, JobStore.JobStore>,
    signal?: AbortSignal,
): Promise<A> {
    const runtime = getJobStoreRuntime();

    try {
        await runtime.context();
    } catch (error) {
        // A runtime never retries a failed start, say while Postgres is down, so the next call
        // needs a new one.
        if (jobStoreRuntime === runtime) await disposeJobStoreRuntime();
        throw error;
    }

    return runtime.runPromise(effect, { signal });
}

export async function disposeJobStoreRuntime(): Promise<void> {
    const runtime = jobStoreRuntime;

    if (!runtime) return;
    jobStoreRuntime = undefined;
    jobStoreRuntimeUrl = undefined;

    if (globalThis.__clowderJobStoreDispose === disposeJobStoreRuntime)
        globalThis.__clowderJobStoreDispose = undefined;
    await runtime.dispose();
}
