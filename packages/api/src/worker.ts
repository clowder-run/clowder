import { startWorker } from "@clowder/workflows/lifecycle";
import { syncBackups } from "./backups/sync";
import { checkoutSource } from "./git/checkout";
import { watchGitSources } from "./git/watch";
import { appSecret, databaseUrl } from "@clowder/config/env";
import { encryptLegacySidecarTokens } from "@clowder/db/clusters";
import { encryptLegacyVariables } from "@clowder/db/legacy-variables";
import { monitoringWorkerLive, pollInitializationOutbox } from "@clowder/workflows/runtime";
import { runWithJobStore } from "@clowder/workflows/store";
import { Effect, Layer } from "effect";
import type { Database } from "@clowder/db";

/** Encrypts Variables stored in plain text, trying again each minute until it gets through them all. */
function encryptStoredVariables(db: Database) {
    encryptLegacyVariables(db).catch((error: Error) => {
        // Drizzle's own message lists the query's parameters, which hold the Variables.
        console.error(
            "[worker] Could not encrypt stored Variables, trying again in a minute:",
            error.cause instanceof Error ? error.cause.message : error.name,
        );
        setTimeout(() => encryptStoredVariables(db), 60_000).unref();
    });
}

/**
 * Run the background job worker: inside the web server, or as the standalone apps/worker.
 *
 * Call once at process startup (never during `vite build`). The queue itself
 * lives in Postgres via effect-mq, so jobs survive restarts: an
 * in-flight job is reclaimed by the stall sweeper and the outbox sweep
 * re-enqueues anything committed while the queue was unreachable.
 */
export function startMonitoringWorker(db: Database) {
    databaseUrl();
    appSecret();

    encryptLegacySidecarTokens(db).catch((error: Error) =>
        console.error("[worker] Could not encrypt legacy sidecar tokens:", error.message),
    );

    encryptStoredVariables(db);
    // Again for what an older version saved while this one was replacing it.
    setTimeout(() => encryptStoredVariables(db), 10 * 60_000).unref();

    startWorker(
        Layer.launch(
            monitoringWorkerLive({ watchGitSources, checkout: checkoutSource, syncBackups }),
        ),
        Effect.promise((signal) => runWithJobStore(pollInitializationOutbox(db), signal)),
    );
}
