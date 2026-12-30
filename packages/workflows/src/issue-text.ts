// Client-safe: the sidebar and the notification channels word a cluster's problems the same way.

/** An issue, like `web-1 is running low on disk on /: 90% or more is used`, as what is wrong and the rest. */
function splitIssue(issue: string) {
    const [title = issue, ...detail] = issue.split(": ");

    return { title, detail: detail.join(": ") };
}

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
