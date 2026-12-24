// Production has its project's id and is what the canvas shows without `?env=`.
export function projectHref(projectId: string, environmentId = projectId) {
    const query = environmentId === projectId ? "" : `?env=${environmentId}`;

    return `/projects/${projectId}/canvas${query}`;
}

// A resource opens as the selected card on its project's canvas.
export function resourceHref(projectId: string, resourceId: string, environmentId = projectId) {
    const query = environmentId === projectId ? "" : `&env=${environmentId}`;

    return `/projects/${projectId}/canvas?node=${resourceId}${query}`;
}

// System-managed cluster services (monitoring, Caddy, builders) live under their cluster.
export function clusterServiceHref(clusterId: string, resourceId: string) {
    return `/clusters/${clusterId}/services/${resourceId}`;
}

/** Where a project is created that goes on with one of its create forms, like `git?branch=main`. */
export function newProjectHref(then: string) {
    return `/projects?${new URLSearchParams({ dialog: "create-project", then })}`;
}
