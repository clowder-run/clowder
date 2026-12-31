import { resourceHref } from "$lib/api/hrefs";
import { isForbidden } from "$lib/api/errors";
import { orpc } from "$lib/api/orpc";
import { createQuery } from "@tanstack/svelte-query";
import { describeIssues } from "@clowder/workflows/issue-text";
import { type AppNotification, explainedBy, resolvedClusterTitle } from "$lib/notifications";
import { formatDurationMs } from "$lib/format";

/** The query's rows, but not the ones cached from before the member lost access. */
function visible<Row>(query: { data: Row[] | undefined; error: Error | null }) {
    return isForbidden(query.error) ? [] : (query.data ?? []);
}

function failureTitle(name: string, job: string | null) {
    if (job === "ProvisionSandbox") return `Deploying sandbox ${name} failed`;

    if (job === "DestroySandbox") return `Destroying sandbox ${name} failed`;

    return `${name} failed to deploy`;
}

const plain = {
    cause: null,
    place: null,
    icon: null,
    subject: "resource",
    parentId: null,
    retry: null,
    link: null,
} as const;

const polling = {
    retry: false,
    refetchInterval: ({ state }: { state: { error: Error | null } }) =>
        isForbidden(state.error) ? (false as const) : 60_000,
};

/** What needs attention across the organization. A notification goes away once its problem is fixed. */
export function useNotifications() {
    const clustersQuery = createQuery(() =>
        orpc.cluster.listUnhealthyClusters.queryOptions(polling),
    );

    const failedQuery = createQuery(() => orpc.projects.listFailedResources.queryOptions(polling));

    const crashingQuery = createQuery(() =>
        orpc.projects.listCrashingResources.queryOptions(polling),
    );

    const clusters = $derived(
        visible(clustersQuery).map(({ id, name, problem, issues, at }): AppNotification => {
            const unreachable = problem === "unreachable";
            const { title, detail } = describeIssues(name, issues);
            const href = `/clusters/${id}`;

            return {
                ...plain,
                id,
                severity: unreachable ? "error" : "warning",
                title: unreachable ? `${name} is unreachable` : title,
                cause: unreachable ? "It didn't answer the health check." : detail || null,
                // The only issue took the title, so this says where it is.
                place: !unreachable && issues.length === 1 ? name : null,
                subject: "cluster",
                href,
                at: new Date(at),
                link: { label: "Open cluster", href },
            };
        }),
    );

    const deployments = $derived(
        visible(failedQuery).flatMap((resource): AppNotification[] => {
            if (resource.isBucket) return [];

            const href = `${resourceHref(resource.projectId, resource.id, resource.environmentId)}&tab=deployments`;

            return [
                {
                    ...plain,
                    id: resource.id,
                    severity: "error",
                    title: failureTitle(resource.name, resource.job),
                    cause: resource.cause,
                    place: resource.projectName,
                    icon: resource.icon,
                    href,
                    at: resource.failedAt,
                    parentId: explainedBy(resource, visible(clustersQuery)),
                    retry:
                        resource.canRetry && resource.deploymentId
                            ? {
                                  projectId: resource.projectId,
                                  resourceId: resource.id,
                                  retryOf: resource.deploymentId,
                                  recreate: resource.recreate,
                              }
                            : null,
                    link:
                        resource.deploymentId && resource.canReadLogs
                            ? { label: "Logs", href: `${href}&deployment=${resource.deploymentId}` }
                            : null,
                },
            ];
        }),
    );

    const buckets = $derived(
        visible(failedQuery).flatMap((resource): AppNotification[] =>
            resource.isBucket
                ? [
                      {
                          ...plain,
                          id: resource.id,
                          severity: "error",
                          title: `Bucket ${resource.name} failed`,
                          place: resource.projectName,
                          icon: resource.icon,
                          subject: "bucket",
                          href: resourceHref(
                              resource.projectId,
                              resource.id,
                              resource.environmentId,
                          ),
                          at: null,
                      },
                  ]
                : [],
        ),
    );

    const crashing = $derived(
        visible(crashingQuery).map((resource): AppNotification => {
            const href = resource.canOpen
                ? `${resourceHref(resource.projectId, resource.id, resource.environmentId)}&tab=logs`
                : null;

            return {
                ...plain,
                id: `${resource.id}:crashing`,
                severity: "error",
                title: `${resource.name} keeps restarting`,
                place: resource.projectName,
                icon: resource.icon,
                href,
                at: resource.since,
                link: href ? { label: "Logs", href } : null,
            };
        }),
    );

    // Clusters lead because they often explain the rest.
    const all = $derived([...clusters, ...crashing, ...deployments, ...buckets]);

    const pending = $derived(
        clustersQuery.isPending || failedQuery.isPending || crashingQuery.isPending,
    );

    const incomplete = $derived(
        [clustersQuery, failedQuery, crashingQuery].some(
            (query) => query.isError && !isForbidden(query.error),
        ),
    );

    return {
        get all() {
            return all;
        },
        get clusters() {
            return clusters;
        },
        get deployments() {
            return deployments;
        },
        get pending() {
            return pending;
        },
        /** Some checks failed, so notifications may be missing. */
        get incomplete() {
            return incomplete;
        },
    };
}

/** Problems that are over, from the last 30 days; only asked for while `shown`. */
export function useResolvedProblems(shown: () => boolean) {
    const clustersQuery = createQuery(() => ({
        ...orpc.cluster.listResolvedProblems.queryOptions(polling),
        enabled: shown(),
    }));

    const fixedQuery = createQuery(() => ({
        ...orpc.projects.listFixedDeployments.queryOptions(polling),
        enabled: shown(),
    }));

    const crashesQuery = createQuery(() => ({
        ...orpc.projects.listResolvedCrashes.queryOptions(polling),
        enabled: shown(),
    }));

    const lasted = ({ startedAt, resolvedAt }: { startedAt: Date; resolvedAt: Date }) =>
        formatDurationMs(resolvedAt.getTime() - startedAt.getTime());

    const clusters = $derived(
        visible(clustersQuery).map((row) => ({
            id: row.id,
            title: resolvedClusterTitle(row.name, row.problem, row.issues),
            detail: `${row.problem === "unreachable" ? "Back" : `${row.name} · Resolved`} after ${lasted(row)}`,
            icon: null,
            subject: "cluster" as const,
            href: `/clusters/${row.clusterId}`,
            createdAt: row.resolvedAt,
        })),
    );

    const deployments = $derived(
        visible(fixedQuery).map((row) => ({
            id: `${row.id}:${row.resolvedAt.getTime()}`,
            title: failureTitle(row.name, row.job),
            detail: `${row.projectName} · Fixed after ${lasted(row)}`,
            icon: row.icon,
            subject: "resource" as const,
            href: `${resourceHref(row.projectId, row.id, row.environmentId)}&tab=deployments`,
            createdAt: row.resolvedAt,
        })),
    );

    const crashes = $derived(
        visible(crashesQuery).map((row) => ({
            id: `${row.id}:crashing:${row.resolvedAt.getTime()}`,
            title: `${row.name} kept restarting`,
            detail: `${row.projectName} · Stopped after ${lasted(row)}`,
            icon: row.icon,
            subject: "resource" as const,
            href: row.canOpen
                ? `${resourceHref(row.projectId, row.id, row.environmentId)}&tab=logs`
                : null,
            createdAt: row.resolvedAt,
        })),
    );

    const all = $derived(
        [...clusters, ...deployments, ...crashes].toSorted(
            (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
        ),
    );

    const queries = $derived([clustersQuery, fixedQuery, crashesQuery]);

    return {
        get all() {
            return all;
        },
        get pending() {
            return queries.some((query) => query.isPending);
        },
        get incomplete() {
            return queries.some((query) => query.isError && !isForbidden(query.error));
        },
    };
}
