import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import {
    type ClusterHealthProblem,
    type ClusterKind,
    clusters,
    kubernetesClusters,
} from "@clowder/db/schema/index";
import { kubernetesClient } from "@clowder/kubernetes/client";
import {
    type ClusterDiagnostics,
    hasSidecar,
    type SidecarColumns,
    ucClient,
    unwrap,
} from "@clowder/uncloud";
import { eq, isNull } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import { queueClusterNotification } from "./notifications/send";

const CHECK_TIMEOUT_MS = 10_000;

// A restarting sidecar or a dropped packet is over by then, so it notifies nobody.
const RECHECK_DELAY_MS = 20_000;

/** A Kubernetes cluster's health in the sidecar's diagnostics shape: degraded while the token lacks access. */
export function kubernetesDiagnostics(missing: string[]): ClusterDiagnostics {
    return {
        status: missing.length ? "degraded" : "healthy",
        issues: missing.map((access) => `The token can't ${access}.`),
        links: [],
        machines: [],
        versionDrift: false,
    };
}

/** What the cluster says about its health; null when it can't be reached, which is a state, not an error. */
export async function clusterDiagnostics(
    db: Database,
    cluster: SidecarColumns & { id: string; kind: ClusterKind },
    signal?: AbortSignal,
): Promise<ClusterDiagnostics | null> {
    const timeout = AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(CHECK_TIMEOUT_MS),
    ]);

    try {
        // This runs every minute, so only whether the API server takes the token. The full check's
        // ~60 access reviews run on the cluster's page and in the hourly health check, which store
        // the access the token lacks.
        if (cluster.kind === "kubernetes") {
            const credentials = await kubernetesCredentials(db, cluster.id);

            if (!credentials) return null;

            await kubernetesClient(credentials).send("GET", "/version", { signal: timeout });

            const [stored] = await db
                .select({ missing: kubernetesClusters.missingAccess })
                .from(kubernetesClusters)
                .where(eq(kubernetesClusters.clusterId, cluster.id));

            return kubernetesDiagnostics(stored?.missing ?? []);
        }

        if (!hasSidecar(cluster)) return null;

        const uc = ucClient(cluster.sidecarUrl, {
            token: cluster.sidecarToken,
            certificate: cluster.sidecarCertificate,
        });

        return await unwrap(uc.GET("/api/v1/cluster/diagnostics", { signal: timeout }));
    } catch (error) {
        if (signal?.aborted) throw error;

        return null;
    }
}

function problemOf(diagnostics: ClusterDiagnostics | null): ClusterHealthProblem | null {
    if (!diagnostics) return "unreachable";

    return diagnostics.status === "degraded" ? "degraded" : null;
}

/**
 * Checks every cluster that finished setting up and notifies its organization when one becomes
 * unhealthy or recovers. A change has to survive a second check, so a blip notifies nobody.
 */
export async function watchClusterHealth(
    db: Database,
    signal: AbortSignal,
    recheckDelay = RECHECK_DELAY_MS,
) {
    const watched = await db
        .select({
            id: clusters.id,
            name: clusters.name,
            kind: clusters.kind,
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
            healthProblem: clusters.healthProblem,
        })
        .from(clusters)
        .where(isNull(clusters.provisioning));

    await Promise.all(
        watched.map(async (cluster) => {
            try {
                const first = problemOf(await clusterDiagnostics(db, cluster, signal));

                if (first === cluster.healthProblem) return;

                await sleep(recheckDelay, undefined, { signal });
                const diagnostics = await clusterDiagnostics(db, cluster, signal);

                if (problemOf(diagnostics) !== first) return;

                // Queued before it's stored: if queueing fails, the next tick tries again.
                await queueClusterNotification(db, cluster.id, first, diagnostics?.issues ?? []);
                await db
                    .update(clusters)
                    .set({ healthProblem: first })
                    .where(eq(clusters.id, cluster.id));
            } catch (error) {
                // One cluster's failure must not stop the others.
                signal.throwIfAborted();
                console.error(`Watching the health of cluster ${cluster.id} failed:`, error);
            }
        }),
    );
}
