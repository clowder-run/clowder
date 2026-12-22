import { resourceHref } from "$lib/api/hrefs";
import { orpc } from "$lib/api/orpc";
import { createQuery } from "@tanstack/svelte-query";
import { useClusters } from "./use-clusters.svelte";

export type AppNotification = {
    id: string;
    severity: "warning" | "error";
    title: string;
    detail: string;
    href: string;
    at?: Date | null;
};

/** What needs attention across the organization. A notification goes away once its problem is fixed. */
export function useNotifications() {
    const clusterList = useClusters();

    const projectsQuery = createQuery(() =>
        orpc.projects.listProjectOverviews.queryOptions({ refetchInterval: 60_000 }),
    );

    const clusters = $derived(
        clusterList.clusters.flatMap((cluster): AppNotification[] => {
            const notification = { id: cluster.id, href: `/clusters/${cluster.id}` };

            if (cluster.unreachable)
                return [
                    {
                        ...notification,
                        severity: "error",
                        title: `${cluster.name} is unreachable`,
                        detail: "It didn't answer the health check",
                    },
                ];

            if (cluster.diagnostics?.status !== "degraded") return [];

            return [
                {
                    ...notification,
                    severity: "warning",
                    title: `${cluster.name} is degraded`,
                    detail: cluster.diagnostics.issues.join(", "),
                },
            ];
        }),
    );

    const deployments = $derived(
        (projectsQuery.data ?? [])
            .flatMap((project) =>
                project.resources.flatMap((resource): AppNotification[] =>
                    resource.status === "failed"
                        ? [
                              {
                                  id: resource.id,
                                  severity: "error",
                                  title: `${resource.name} failed to deploy`,
                                  detail: project.name,
                                  href: `${resourceHref(project.id, resource.id)}&tab=deployments`,
                                  at: resource.deployedAt,
                              },
                          ]
                        : [],
                ),
            )
            .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0)),
    );

    const pending = $derived(
        clusterList.query.isPending ||
            projectsQuery.isPending ||
            clusterList.clusters.some((cluster) => !cluster.setup && cluster.diagnosticsPending),
    );

    const incomplete = $derived(clusterList.query.isError || projectsQuery.isError);

    return {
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
