import { resourceHref } from "$lib/api/hrefs";
import { isForbidden } from "$lib/api/errors";
import { orpc } from "$lib/api/orpc";
import { createQuery } from "@tanstack/svelte-query";
import { describeIssues } from "@clowder/workflows/issue-text";

export type AppNotification = {
    id: string;
    severity: "warning" | "error";
    title: string;
    detail: string;
    href: string;
    at: Date | null;
};

/** The query's rows, but not the ones cached from before the member lost access. */
function visible<Row>(query: { data: Row[] | undefined; error: Error | null }) {
    return isForbidden(query.error) ? [] : (query.data ?? []);
}

function failureTitle(name: string, job: string | null) {
    if (job === "ProvisionSandbox") return `Creating sandbox ${name} failed`;

    if (job === "DestroySandbox") return `Destroying sandbox ${name} failed`;

    return `${name} failed to deploy`;
}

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

            return {
                id,
                severity: unreachable ? "error" : "warning",
                title: unreachable ? `${name} is unreachable` : title,
                detail: unreachable
                    ? "It didn't answer the health check"
                    : // The only issue took the title, so this says where it is.
                      issues.length === 1
                      ? [name, detail].filter(Boolean).join(" · ")
                      : detail,
                href: `/clusters/${id}`,
                at: new Date(at),
            };
        }),
    );

    const deployments = $derived(
        visible(failedQuery).flatMap((resource): AppNotification[] =>
            resource.isBucket
                ? []
                : [
                      {
                          id: resource.id,
                          severity: "error",
                          title: failureTitle(resource.name, resource.job),
                          detail: resource.projectName,
                          href: `${resourceHref(resource.projectId, resource.id, resource.environmentId)}&tab=deployments`,
                          at: resource.failedAt,
                      },
                  ],
        ),
    );

    const buckets = $derived(
        visible(failedQuery).flatMap((resource): AppNotification[] =>
            resource.isBucket
                ? [
                      {
                          id: resource.id,
                          severity: "error",
                          title: `Bucket ${resource.name} failed`,
                          detail: resource.projectName,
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
        visible(crashingQuery).map((resource): AppNotification => ({
            id: `${resource.id}:crashing`,
            severity: "error",
            title: `${resource.name} keeps restarting`,
            detail: resource.projectName,
            href: `${resourceHref(resource.projectId, resource.id, resource.environmentId)}&tab=logs`,
            at: resource.since,
        })),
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
