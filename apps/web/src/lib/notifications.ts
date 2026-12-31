import { describeIssues, isLowDisk } from "@clowder/workflows/issue-text";

export type AppNotification = {
    id: string;
    severity: "warning" | "error";
    title: string;
    /** Why it happened, when that's known. */
    cause: string | null;
    /** Where it happened, when the title doesn't say. */
    place: string | null;
    /** The resource's own icon; null shows `subject`'s. */
    icon: string | null;
    subject: "cluster" | "resource" | "bucket";
    /** Null when whoever reads it can't open where it leads. */
    href: string | null;
    at: Date | null;
    /** The notification of the cluster problem that explains this one. */
    parentId: string | null;
    /** The failed deployment, when deploying again ships the same. */
    retry: { projectId: string; resourceId: string; retryOf: string; recreate: boolean } | null;
    /** Where the button beside it goes. */
    link: { label: string; href: string } | null;
};

/** The unhealthy cluster that explains a failure: only a disk that filled up, on one low on disk. */
export function explainedBy(
    failure: { clusterId: string; diskFull: boolean },
    clusters: { id: string; issues: string[] }[],
) {
    if (!failure.diskFull) return null;

    return (
        clusters.find(({ id, issues }) => id === failure.clusterId && issues.some(isLowDisk))?.id ??
        null
    );
}

/** What a cluster's problem is called once it's over. */
export function resolvedClusterTitle(name: string, problem: string | null, issues: string[]) {
    if (problem === "unreachable") return `${name} was unreachable`;

    return describeIssues(name, issues).title.replace(
        / is (?=running low|down|degraded)/u,
        " was ",
    );
}
