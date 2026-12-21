import type { Database } from "@clowder/db";
import { deleteExpiredAuditLogs } from "@clowder/db/audit";
import { readyBuckets, setBucketMetadata } from "@clowder/db/buckets";
import { kubernetesClusterCredentials, setKubernetesClusterCheck } from "@clowder/db/clusters";
import { deleteExpiredDeployments } from "@clowder/db/deployments";
import { checkCluster } from "@clowder/kubernetes/check";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { getS3BucketUsage } from "@clowder/s3";

// Like the cluster page's check: one slow API server mustn't hold up the others.
const CLUSTER_CHECK_TIMEOUT_MS = 10_000;

// Generous per-bucket budget so large generic S3 scans can finish; individual requests/pages time out in 10-15s.
const BUCKET_MEASURE_TIMEOUT_MS = 120_000;

// Cap the entire bucket-measurement phase so many slow buckets can't exhaust the HealthCheck job timeout.
const BUCKET_PHASE_TIMEOUT_MS = 5 * 60_000;

const BUCKET_MEASURE_CONCURRENCY = 4;

// Runs once per HealthCheck tick (see HEALTH_CHECK_CRON in runtime.ts).
// Throwing fails this tick only; the next tick runs regardless.
// Without a cluster it checks every cluster.
export async function runHealthCheck(db: Database, signal: AbortSignal, clusterId?: string) {
    // TODO: sidecar reachability, S3 connection tests.
    signal.throwIfAborted();

    // Run retention before slow network scans so it is never crowded out by the job timeout.
    if (!clusterId) {
        await deleteExpiredAuditLogs(db);
        // Reclaiming space can wait for the next tick; the checks below can't.
        await deleteExpiredDeployments(db).catch((error) =>
            console.error("Deleting expired deployments failed:", error),
        );
    }

    await checkKubernetesClusters(db, signal, clusterId);
    await measureBuckets(db, signal, clusterId);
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
    let next = 0;

    const worker = async () => {
        while (next < items.length) {
            signal.throwIfAborted();

            if (phaseSignal.aborted) return;

            const item = items[next++];

            if (!item) return;

            const { bucket, connection } = item;

            try {
                const usage = await getS3BucketUsage(
                    connection,
                    bucket.name,
                    AbortSignal.any([phaseSignal, AbortSignal.timeout(BUCKET_MEASURE_TIMEOUT_MS)]),
                );

                // The provider has not measured this bucket yet; keep the last snapshot.
                if (!usage) continue;

                await setBucketMetadata(db, bucket.resourceId, {
                    size: usage.size,
                    objects: usage.objects,
                    measuredAt: usage.measuredAt.toISOString(),
                });
            } catch (error) {
                // One unreachable provider must not stop the other buckets; the last snapshot stays.
                signal.throwIfAborted();

                if (phaseSignal.aborted) return;

                console.error(`Measuring bucket ${bucket.name} failed:`, error);
            }
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(BUCKET_MEASURE_CONCURRENCY, items.length) }, worker),
    );
}
