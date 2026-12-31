import type { Database } from "@clowder/db";
import { deleteExpiredAuditLogs } from "@clowder/db/audit";
import { forgetExpiredRunResources } from "@clowder/db/backups";
import { readyBuckets, setBucketMetadata, setS3ConnectionTest } from "@clowder/db/buckets";
import { kubernetesClusterCredentials, setKubernetesClusterCheck } from "@clowder/db/clusters";
import { deleteExpiredDeployments } from "@clowder/db/deployments";
import { deleteExpiredResolvedProblems } from "@clowder/db/resolved-problems";
import { s3Connections } from "@clowder/db/schema/index";
import { checkCluster } from "@clowder/kubernetes/check";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { getS3BucketUsage, s3FailureMessage, testS3Connection } from "@clowder/s3";
import { eq, sql } from "drizzle-orm";

// Like the cluster page's check: one slow API server mustn't hold up the others.
const CLUSTER_CHECK_TIMEOUT_MS = 10_000;

// Generous per-bucket budget so large generic S3 scans can finish; individual requests/pages time out in 10-15s.
const BUCKET_MEASURE_TIMEOUT_MS = 120_000;

// Cap the entire bucket-measurement phase so many slow buckets can't exhaust the HealthCheck job timeout.
const BUCKET_PHASE_TIMEOUT_MS = 5 * 60_000;

// Those that weren't reached in time go first the next hour.
const S3_TEST_PHASE_TIMEOUT_MS = 2 * 60_000;

const S3_CONCURRENCY = 4;

// Runs once per HealthCheck tick (see HEALTH_CHECK_CRON in runtime.ts).
// Throwing fails this tick only; the next tick runs regardless.
// Without a cluster it checks every cluster.
export async function runHealthCheck(db: Database, signal: AbortSignal, clusterId?: string) {
    signal.throwIfAborted();

    // Run retention before slow network scans so it is never crowded out by the job timeout.
    if (!clusterId) {
        await deleteExpiredAuditLogs(db);
        await deleteExpiredResolvedProblems(db);
        // Reclaiming space can wait for the next tick; the checks below can't.
        await deleteExpiredDeployments(db).catch((error) =>
            console.error("Deleting expired deployments failed:", error),
        );
        await forgetExpiredRunResources(db).catch((error) =>
            console.error("Forgetting the resources of expired backups failed:", error),
        );
    }

    await checkKubernetesClusters(db, signal, clusterId);

    // Connections belong to no cluster.
    if (!clusterId) await testS3Connections(db, signal);

    await measureBuckets(db, signal, clusterId);
}

/** Handles every item, a few at a time, and stops taking new ones once `signal` aborts. */
async function inTurns<T>(items: T[], signal: AbortSignal, handle: (item: T) => Promise<void>) {
    let next = 0;

    const worker = async () => {
        while (next < items.length && !signal.aborted) await handle(items[next++]!);
    };

    await Promise.all(Array.from({ length: Math.min(S3_CONCURRENCY, items.length) }, worker));
}

/**
 * Whether each S3 connection still works, so a key that expired shows before a bucket needs it. With
 * a connection it tests only that one, which was just saved.
 */
export async function testS3Connections(db: Database, signal: AbortSignal, connectionId?: string) {
    const connections = await db
        .select()
        .from(s3Connections)
        .where(connectionId ? eq(s3Connections.id, connectionId) : undefined)
        .orderBy(sql`${s3Connections.lastTestedAt} asc nulls first`);

    const phaseSignal = AbortSignal.any([signal, AbortSignal.timeout(S3_TEST_PHASE_TIMEOUT_MS)]);

    await inTurns(connections, phaseSignal, async (connection) => {
        const error = await testS3Connection(connection, phaseSignal).then(
            () => null,
            (cause: Error) => s3FailureMessage(cause),
        );

        // Out of time says nothing about the connection.
        if (!phaseSignal.aborted) await setS3ConnectionTest(db, connection, error);
    });
    signal.throwIfAborted();
}

// Stores what each Kubernetes cluster runs and supports, which the cluster list and feature
// gates read, so a role re-applied or a component installed shows without opening its page.
async function checkKubernetesClusters(db: Database, signal: AbortSignal, clusterId?: string) {
    for (const { clusterId: id, ...credentials } of await kubernetesClusterCredentials(
        db,
        clusterId,
    )) {
        signal.throwIfAborted();

        try {
            const { distribution, capabilities, failed, missing } = await checkCluster(
                kubernetesClient(credentials),
                AbortSignal.any([signal, AbortSignal.timeout(CLUSTER_CHECK_TIMEOUT_MS)]),
                credentials.namespaces,
            );

            await setKubernetesClusterCheck(db, id, distribution, capabilities, failed, missing);
        } catch (error) {
            // An unreachable cluster keeps what the last check found.
            signal.throwIfAborted();
            console.error(`Checking Kubernetes cluster ${id} failed:`, error);
        }
    }
}

async function measureBuckets(db: Database, signal: AbortSignal, clusterId?: string) {
    const items = await readyBuckets(db, clusterId);

    if (items.length === 0) return;

    const phaseSignal = AbortSignal.any([signal, AbortSignal.timeout(BUCKET_PHASE_TIMEOUT_MS)]);

    await inTurns(items, phaseSignal, async ({ bucket, connection }) => {
        try {
            const usage = await getS3BucketUsage(
                connection,
                bucket.name,
                AbortSignal.any([phaseSignal, AbortSignal.timeout(BUCKET_MEASURE_TIMEOUT_MS)]),
            );

            // The provider has not measured this bucket yet; keep the last snapshot.
            if (!usage) return;

            await setBucketMetadata(db, bucket.resourceId, {
                size: usage.size,
                objects: usage.objects,
                measuredAt: usage.measuredAt.toISOString(),
            });
        } catch (error) {
            // One unreachable provider must not stop the other buckets; the last snapshot stays.
            if (!phaseSignal.aborted)
                console.error(`Measuring bucket ${bucket.name} failed:`, error);
        }
    });
    signal.throwIfAborted();
}
