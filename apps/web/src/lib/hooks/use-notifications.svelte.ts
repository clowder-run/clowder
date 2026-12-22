import { resourceHref } from "$lib/api/hrefs";
import { orpc } from "$lib/api/orpc";
import { ORPCError } from "@orpc/client";
import { createQuery } from "@tanstack/svelte-query";

export type AppNotification = {
    id: string;
    severity: "warning" | "error";
    title: string;
    detail: string;
    href: string;
    at: Date | null;
};

/** The member's grants don't cover it, so there is nothing to show or ask for again. */
function isForbidden(error: Error | null) {
    return error instanceof ORPCError && error.code === "FORBIDDEN";
}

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

    const clusters = $derived(
        visible(clustersQuery).map(({ id, name, problem, issues, at }): AppNotification => {
            const unreachable = problem === "unreachable";

            return {
                id,
                severity: unreachable ? "error" : "warning",
                title: `${name} is ${problem}`,
                detail: unreachable ? "It didn't answer the health check" : issues.join(", "),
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

    // Clusters lead because they often explain the rest.
    const all = $derived([...clusters, ...deployments, ...buckets]);

    const pending = $derived(clustersQuery.isPending || failedQuery.isPending);

    const incomplete = $derived(
        [clustersQuery, failedQuery].some((query) => query.isError && !isForbidden(query.error)),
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
