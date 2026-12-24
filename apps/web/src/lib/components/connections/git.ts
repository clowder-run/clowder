import type { AppRouterClient } from "@clowder/api/routers/index";
import type { AttentionItem } from "$lib/components/shared/attention-list.svelte";

type Connections = AppRouterClient["connections"];

export type GitConnection = Awaited<ReturnType<Connections["list"]>>["connections"][number];

export type GitResource = Awaited<ReturnType<Connections["listResources"]>>[number];

type GitDeploys = Awaited<ReturnType<Connections["getActivity"]>>["deploys"];

export type GitStatus = Awaited<ReturnType<Connections["check"]>>["status"];

/** `acme/shop`, out of a repository's clone URL. */
export function repositoryName(url: string) {
    return url
        .replace(/^[a-z]+:\/\/[^/]+\//u, "")
        .replace(/^[^@]+@[^:]+:/u, "")
        .replace(/\.git$/u, "");
}

/** Where a repository can be read in a browser; SSH remotes have no page. */
export function repositoryHref(url: string) {
    return url.startsWith("https://") ? url.replace(/\.git$/u, "") : undefined;
}

/** How a connection signs in to its server. */
export function gitSignIn({
    authType,
    hasCredentials,
    serverUrl,
}: Pick<GitConnection, "authType" | "hasCredentials" | "serverUrl">) {
    if (authType === "oauth") return "OAuth";

    if (!hasCredentials) return "No credentials";

    return serverUrl.startsWith("ssh:") ? "SSH key" : "Access token";
}

/** What keeps a connection's pushes from deploying, each with what fixes it. */
export function gitProblems(
    connection: GitConnection,
    status: GitStatus | undefined,
    resources: GitResource[],
    editHref: string,
): AttentionItem[] {
    const items: AttentionItem[] = [];

    if (status === "refused")
        items.push({
            level: "error",
            title: `${connection.name} refuses the sign-in`,
            detail: "Pushes don't deploy until you sign in again",
            action: {
                label: connection.authType === "oauth" ? "Reconnect" : "Replace token",
                href: editHref,
            },
        });

    if (status === "unreachable")
        items.push({
            level: "error",
            title: `${connection.name} can't be reached`,
            detail: "Pushes don't deploy until its address and credentials work",
            action: { label: "Edit", href: editHref },
        });

    for (const { name, lastDeploy } of resources)
        if (lastDeploy?.status === "failed")
            items.push({
                level: "error",
                title: `${name} failed to deploy`,
                detail: lastDeploy.error?.split("\n")[0],
                action: { label: "Open log", href: `/deployments/${lastDeploy.id}` },
            });

    return items;
}

/**
 * Deployments per repository on each of the last seven days, in the viewer's time zone: the ones in
 * use, and any other that was deployed.
 */
export function deployDays(repositoryUrls: string[], deploys: GitDeploys, now: Date) {
    const days = Array.from(
        { length: 7 },
        (_, index) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + index),
    );

    const deployed = deploys
        .filter(({ at }) => at >= days[0]!)
        .map(({ repositoryUrl }) => repositoryUrl);

    const rows = [...new Set([...repositoryUrls, ...deployed])].map((url) => {
        const own = deploys.filter(({ repositoryUrl }) => repositoryUrl === url);

        const cells = days.map((day) => {
            const same = own.filter(({ at }) => at.toDateString() === day.toDateString());

            return {
                day,
                count: same.reduce((sum, { count }) => sum + count, 0),
                failed: same.reduce((sum, { failed }) => sum + failed, 0),
            };
        });

        return {
            url,
            name: repositoryName(url),
            cells,
            total: cells.reduce((sum, { count }) => sum + count, 0),
        };
    });

    return {
        days,
        rows: rows.toSorted((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
        total: rows.reduce((sum, { total }) => sum + total, 0),
    };
}
