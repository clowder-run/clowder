/** What a key can reach, as combobox values: this, a project id, or `projectId/environmentId`. */
export const ALL_PROJECTS = "all";

export function environmentTarget(projectId: string, environmentId: string) {
    return `${projectId}/${environmentId}`;
}

/** The new selection, where a broader pick replaces the narrower ones it covers and the reverse. */
export function changeTargets(current: string[], next: string[]): string[] {
    const added = next.find((target) => !current.includes(target));

    if (added === undefined) return next;

    if (added === ALL_PROJECTS) return [ALL_PROJECTS];

    const [projectId] = added.split("/");

    return next.filter(
        (target) =>
            target === added ||
            (target !== ALL_PROJECTS && target !== projectId && !target.startsWith(`${added}/`)),
    );
}

/** The API's target input, or null when nothing is selected: that must never mean every project. */
export function targetInput(targets: string[]) {
    if (targets.length === 0) return null;

    if (targets.includes(ALL_PROJECTS)) return { scope: "all" as const };

    const projects = new Map<string, string[] | null>();

    for (const target of targets) {
        const [projectId = "", environmentId] = target.split("/");

        projects.set(
            projectId,
            environmentId ? [...(projects.get(projectId) ?? []), environmentId] : null,
        );
    }

    return {
        scope: "selected" as const,
        projects: [...projects].map(([projectId, environmentIds]) => ({
            projectId,
            environmentIds,
        })),
    };
}
