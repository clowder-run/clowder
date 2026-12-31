import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import {
    type ClusterHealth,
    type ClusterKind,
    clusters,
    deployments,
    kubernetesClusters,
    resolvedProblems,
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
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isUsageIssue, usageIssues } from "./machine-usage";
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

    // Only the cluster's own silence is an answer; an error from Clowder's database throws.
    async function answer<T>(request: Promise<T>) {
        try {
            return await request;
        } catch (error) {
            if (signal?.aborted) throw error;

            return null;
        }
    }

    // This runs every minute, so only whether the API server takes the token. The full check's
    // ~60 access reviews run on the cluster's page and in the hourly health check, which store
    // the access the token lacks.
    if (cluster.kind === "kubernetes") {
        const credentials = await kubernetesCredentials(db, cluster.id);

        if (!credentials) return null;

        const answered = await answer(
            kubernetesClient(credentials)
                .send("GET", "/version", { signal: timeout })
                .then(() => true),
        );

        if (!answered) return null;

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

    return answer(unwrap(uc.GET("/api/v1/cluster/diagnostics", { signal: timeout })));
}

/** What follows an issue's first colon is an error's own text, which can differ on every check. */
const issueKey = (issue: string) => issue.split(": ", 1)[0]!;

/** The issues of `current` that `previous` doesn't have. */
function newIssues(current: string[], previous: string[]) {
    const known = new Set(previous.map(issueKey));

    return current.filter((issue) => !known.has(issueKey(issue)));
}

/** What two checks agree on, or null when they don't: then it was a blip, or it is still changing. */
function confirmed(
    first: ClusterDiagnostics | null,
    second: ClusterDiagnostics | null,
    stored: string[],
) {
    // Whether its machines still run low is unknown, and stays stored until it answers again.
    if (!first && !second)
        return { problem: "unreachable" as const, issues: stored.filter(isUsageIssue) };

    if (!first || !second) return null;

    const seen = [...second.issues, ...newIssues(first.issues, second.issues)];

    if (!seen.length) return { problem: null, issues: [] };

    const seenOnce = [
        ...newIssues(second.issues, first.issues),
        ...newIssues(first.issues, second.issues),
    ];

    // A new issue has to be in both checks, and a stored one has to be gone from both.
    const unconfirmed = new Set(newIssues(seenOnce, stored));
    const issues = seen.filter((issue) => !unconfirmed.has(issue));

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

/** The cluster's own diagnostics, with its machines that run out of disk or memory among the issues. */
async function clusterIssues(
    db: Database,
    cluster: NonNullable<Awaited<ReturnType<typeof watchedCluster>>>,
    stored: string[],
    signal: AbortSignal,
) {
    const diagnostics = await clusterDiagnostics(db, cluster, signal);

    if (!diagnostics) return null;

    const low = await usageIssues(db, cluster, diagnostics.machines, stored, signal);

    return { ...diagnostics, issues: [...diagnostics.issues, ...low] };
}

/** A cluster to check, or undefined when it's gone, being set up, getting a machine or being updated. */
async function watchedCluster(db: Database, id: string) {
    const [cluster] = await db
        .select({
            id: clusters.id,
            kind: clusters.kind,
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
            health: clusters.health,
        })
        .from(clusters)
        .where(
            and(
                eq(clusters.id, id),
                isNull(clusters.provisioning),
                // A machine counts as down until it has joined, and while its daemon restarts for an update.
                notExists(
                    db
                        .select({ id: deployments.id })
                        .from(deployments)
                        .where(
                            and(
                                eq(deployments.clusterId, clusters.id),
                                inArray(deployments.name, ["AddMachine", "UpdateUncloud"]),
                                inArray(deployments.status, ["queued", "running"]),
                            ),
                        ),
                ),
            ),
        );

    return cluster;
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
    const ids = await db.select({ id: clusters.id }).from(clusters);

    await Promise.all(
        ids.map(async ({ id }) => {
            try {
                // Read one by one: a token that can't be decrypted fails its own cluster only.
                const cluster = await watchedCluster(db, id);

                if (!cluster) return;

                const stored = cluster.health?.issues ?? [];
                const first = await clusterIssues(db, cluster, stored, signal);

                if (matches(cluster.health, first)) return;

                await sleep(recheckDelay, undefined, { signal });

                // Its connection may have been fixed meanwhile, or a machine is being added now.
                const current = await watchedCluster(db, id);

                if (!current) return;

                const found = confirmed(
                    first,
                    await clusterIssues(db, current, stored, signal),
                    stored,
                );

                if (found) await saveHealth(db, id, cluster.health, found);
            } catch (error) {
                // One cluster's failure must not stop the others.
                signal.throwIfAborted();
                console.error(`Watching the health of cluster ${id} failed:`, error);
            }
        }),
    );
}

/** What went on when `health` was stored. */
function openProblems(health: ClusterHealth | null): NonNullable<ClusterHealth["open"]> {
    if (!health?.problem) return [];

    if (health.open) return health.open;

    const issues = [...health.issues, ...(health.problem === "unreachable" ? [null] : [])];

    return issues.map((issue) => ({ issue, since: health.at }));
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

    const now = new Date().toISOString();
    const open = openProblems(previous);
    const unreachable = found.problem === "unreachable";

    const ended = unreachable
        ? []
        : open.filter(({ issue }) => issue === null || newIssues([issue], found.issues).length > 0);

    const known = open.flatMap(({ issue }) => (issue === null ? [] : [issue]));
    const isNew = unreachable && !open.some(({ issue }) => issue === null);

    const started = [...newIssues(found.issues, known), ...(isNew ? [null] : [])];

    const health: ClusterHealth = {
        ...found,
        // Dates the last notification, so a late delivery of an older one can tell it's outdated.
        at: notify || !previous ? now : previous.at,
        open: [
            ...open.filter((problem) => !ended.includes(problem)),
            ...started.map((issue) => ({ issue, since: now })),
        ],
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

        if (saved && ended.length)
            await tx.insert(resolvedProblems).values(
                ended.map(({ issue, since }) => ({
                    id: randomUUID(),
                    clusterId,
                    problem: issue === null ? ("unreachable" as const) : ("degraded" as const),
                    issues: issue === null ? [] : [issue],
                    startedAt: new Date(since),
                    resolvedAt: new Date(now),
                })),
            );

        if (saved && notify)
            await queueClusterNotification(tx, clusterId, saved.organizationId, health);
    });
}
