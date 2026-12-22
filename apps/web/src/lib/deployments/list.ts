import type { AppRouterClient } from "@clowder/api/routers/index";
import { logDay } from "$lib/format";

export type DeploymentItem = Awaited<
    ReturnType<AppRouterClient["cluster"]["listAllDeployments"]>
>["items"][number];

/** Stand-in values that give the skeleton a real row's shape. */
export const placeholderDeployment: DeploymentItem = {
    id: "placeholder",
    status: "queued",
    name: "DeployResource",
    spec: null,
    metadata: null,
    error: null,
    images: { app: "ghcr.io/example/app:latest" },
    clusterId: "placeholder",
    clusterName: "Cluster name",
    projectId: null,
    projectName: "Project",
    environmentId: null,
    resourceId: null,
    resourceName: "resource",
    resourceIcon: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    finishedAt: null,
};

/** Splits a newest-first list into local days, named relative to `now`. */
export function groupByDay<T extends { createdAt: Date }>(items: T[], now: number) {
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);

    const names = new Map([
        [logDay(now), "Today"],
        [logDay(yesterday.getTime()), "Yesterday"],
    ]);

    const days = new Map<string, T[]>();

    for (const item of items) {
        const day = logDay(item.createdAt.getTime());
        days.set(day, [...(days.get(day) ?? []), item]);
    }

    return [...days].map(([day, group]) => ({ name: names.get(day) ?? day, items: group }));
}
