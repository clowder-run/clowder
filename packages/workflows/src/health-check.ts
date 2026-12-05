import type { Database } from "@clowder/db";
import { readyBuckets, setBucketMetadata } from "@clowder/db/buckets";
import { kubernetesClusterCredentials, setKubernetesClusterCheck } from "@clowder/db/clusters";
import { checkCluster } from "@clowder/kubernetes/check";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { getS3BucketUsage } from "@clowder/s3";

// Like the cluster page's check: one slow API server mustn't hold up the others.
const CLUSTER_CHECK_TIMEOUT_MS = 10_000;

// Runs once per HealthCheck tick (see HEALTH_CHECK_CRON in runtime.ts).
// Throwing fails this tick only; the next tick runs regardless.
// Without a cluster it checks every cluster.
export async function runHealthCheck(db: Database, signal: AbortSignal, clusterId?: string) {
    // TODO: sidecar reachability, S3 connection tests.
    signal.throwIfAborted();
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
            const { distribution, capabilities, guessed } = await checkCluster(
                kubernetesClient(credentials),
                AbortSignal.any([signal, AbortSignal.timeout(CLUSTER_CHECK_TIMEOUT_MS)]),
            );

            // A probe that failed keeps what the last check found, like an unreachable cluster.
            if (!guessed) await setKubernetesClusterCheck(db, id, distribution, capabilities);
        } catch (error) {
            // An unreachable cluster keeps what the last check found.
            signal.throwIfAborted();
            console.error(`Checking Kubernetes cluster ${id} failed:`, error);
        }
    }
}

async function measureBuckets(db: Database, signal: AbortSignal, clusterId?: string) {
    for (const { bucket, connection } of await readyBuckets(db, clusterId)) {
        signal.throwIfAborted();

        try {
            const usage = await getS3BucketUsage(connection, bucket.name, signal);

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
            console.error(`Measuring bucket ${bucket.name} failed:`, error);
        }
    }
}
