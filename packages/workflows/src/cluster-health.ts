import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import {
    type ClusterHealth,
    type ClusterKind,
    clusters,
    deployments,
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
import { and, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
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

/** What follows an issue's first colon is an error's own text, which can differ on every check. */
const issueKey = (issue: string) => issue.split(": ", 1)[0]!;

/** The issues of `current` that `previous` doesn't have. */
function newIssues(current: string[], previous: string[]) {
    const known = new Set(previous.map(issueKey));

    return current.filter((issue) => !known.has(issueKey(issue)));
}

/** What both checks agree on, or null when they don't: then it was a blip, or it is still changing. */
function confirmed(first: ClusterDiagnostics | null, second: ClusterDiagnostics | null) {
    if (!first && !second) return { problem: "unreachable" as const, issues: [] };

    if (!first || !second) return null;

    if (!first.issues.length && !second.issues.length) return { problem: null, issues: [] };

    const passing = new Set(newIssues(second.issues, first.issues));
    const issues = second.issues.filter((issue) => !passing.has(issue));

    return issues.length ? { problem: "degraded" as const, issues } : null;
}

function matches(health: ClusterHealth | null, diagnostics: ClusterDiagnostics | null) {
    if (!diagnostics) return health?.problem === "unreachable";

    const stored = health?.issues ?? [];

    return (
        health?.problem !== "unreachable" &&
        !newIssues(diagnostics.issues, stored).length &&
        !newIssues(stored, diagnostics.issues).length
    );
}

/**
 * Checks every cluster that finished setting up, stores what it finds and notifies the organization
 * when a cluster gets a new problem or recovers. A change has to survive a second check, so a blip
 * notifies nobody.
 */
export async function watchClusterHealth(
    db: Database,
    signal: AbortSignal,
    recheckDelay = RECHECK_DELAY_MS,
) {
    const watched = await db
        .select({ id: clusters.id, health: clusters.health })
        .from(clusters)
        .where(
            and(
                isNull(clusters.provisioning),
                // A machine being added counts as down until it has joined.
                notExists(
                    db
                        .select({ id: deployments.id })
                        .from(deployments)
                        .where(
                            and(
                                eq(deployments.clusterId, clusters.id),
                                eq(deployments.name, "AddMachine"),
                                inArray(deployments.status, ["queued", "running"]),
                            ),
                        ),
                ),
            ),
        );

    await Promise.all(
        watched.map(async ({ id, health }) => {
            try {
                // Read one by one: a token that can't be decrypted fails its own cluster only.
                const [cluster] = await db
                    .select({
                        id: clusters.id,
                        kind: clusters.kind,
                        sidecarUrl: clusters.sidecarUrl,
                        sidecarToken: clusters.sidecarToken,
                        sidecarCertificate: clusters.sidecarCertificate,
                    })
                    .from(clusters)
                    .where(eq(clusters.id, id));

                if (!cluster) return;

                const first = await clusterDiagnostics(db, cluster, signal);

                if (matches(health, first)) return;

                await sleep(recheckDelay, undefined, { signal });
                const found = confirmed(first, await clusterDiagnostics(db, cluster, signal));

                if (found) await saveHealth(db, id, health, found);
            } catch (error) {
                // One cluster's failure must not stop the others.
                signal.throwIfAborted();
                console.error(`Watching the health of cluster ${id} failed:`, error);
            }
        }),
    );
}

async function saveHealth(
    db: Database,
    clusterId: string,
    previous: ClusterHealth | null,
    found: Omit<ClusterHealth, "at">,
) {
    const notify =
        found.problem !== (previous?.problem ?? null) ||
        newIssues(found.issues, previous?.issues ?? []).length > 0;

    const health = {
        ...found,
        // Dates the last notification, so a late delivery of an older one can tell it's outdated.
        at: notify || !previous ? new Date().toISOString() : previous.at,
    };

    // Together, so a failure to queue leaves the change for the next tick.
    await db.transaction(async (tx) => {
        const [saved] = await tx
            .update(clusters)
            .set({ health })
            .where(
                and(
                    eq(clusters.id, clusterId),
                    // Another worker's check may have saved the same change meanwhile.
                    sql`${clusters.health} is not distinct from ${previous && JSON.stringify(previous)}::jsonb`,
                ),
            )
            .returning({ organizationId: clusters.organizationId });

        if (saved && notify)
            await queueClusterNotification(tx, clusterId, saved.organizationId, health);
    });
}
