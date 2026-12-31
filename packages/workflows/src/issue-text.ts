// Client-safe: the sidebar and the notification channels word a cluster's problems the same way.

/** An issue, like `web-1 is running low on disk on /: 90% or more is used`, as what is wrong and the rest. */
function splitIssue(issue: string) {
    // A mount's path may hold a colon too, so what is used is told apart from the end.
    const [, title, detail] =
        /^(.+): (\d+% or more is used)$/u.exec(issue) ?? /^(.+?): (.+)$/su.exec(issue) ?? [];

    return { title: title ?? issue, detail: detail ?? "" };
}

/** Whether an issue is about a machine's disk filling up, like `machine-usage.ts` words it. */
export const isLowDisk = (issue: string) => / is running low on disk\b/u.test(issue);

/** What to call a degraded cluster's `issues`: the only one by itself, several by their number. */
export function describeIssues(cluster: string, issues: readonly string[]) {
    const [only, ...others] = issues;

    if (only !== undefined && others.length === 0) return splitIssue(only);

    return {
        title: issues.length
            ? `${cluster} has ${issues.length} problems`
            : `${cluster} is degraded`,
        detail: issues.join("\n"),
    };
}
