import { clusterServiceHref } from "$lib/api/hrefs";
import type { AttentionItem } from "$lib/components/shared/attention-list.svelte";
import { ago } from "$lib/format";
import { isOlderUncloud, UNCLOUD_VERSION } from "@clowder/uncloud/uncloud-version";
import { bytes, usageLevel, usedOfTotal, type UsageAmount } from "$lib/observability";

export type MachineUsage = Record<"cpu" | "memory" | "disk", UsageAmount>;

type Machine = {
    id: string;
    name: string;
    daemonVersion?: string;
    dockerVersion?: string;
};

type Problems = {
    clusterId: string;
    machines: Machine[];
    /** What the sidecar's diagnostics found, in its words. */
    issues: string[];
    usage: Map<string, MachineUsage>;
    backups?: {
        buckets: { name: string; status: string; error: string | null }[];
        volumes: {
            volume: string;
            lastBackupAt: Date | null;
            backup: { problem: string | null } | null;
        }[];
    };
    caddy?: {
        resourceId: string;
        monitoring: boolean;
        missingMetrics: string[];
        metricsEndpointOutdated: boolean;
        reconciliationErrors: { machine: string }[];
    };
    /** What the page already knows is wrong, sorted in with the rest. */
    notices: AttentionItem[];
    now: number;
};

const order = { error: 0, warning: 1, info: 2 };

export function worstFirst(items: AttentionItem[]) {
    return items.toSorted((a, b) => order[a.level] - order[b.level]);
}

/** `hel-1 is`, `hel-1 and ash-1 are`, or `5 machines are` once the names would crowd the row. */
function subject(names: string[], noun: string, singular: string, plural: string) {
    const listed =
        names.length > 3 ? `${names.length} ${noun}` : new Intl.ListFormat("en").format(names);

    return `${listed} ${names.length === 1 ? singular : plural}`;
}

function newest(versions: string[]) {
    return versions.toSorted((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
}

/** What each machine runs that is behind the newest in the cluster, like `Docker 28.5.1`. */
export function outdatedVersions(machines: Machine[]) {
    const uncloud = newest(machines.flatMap(({ daemonVersion }) => daemonVersion || []));
    const docker = newest(machines.flatMap(({ dockerVersion }) => dockerVersion || []));
    const outdated = new Map<string, string[]>();

    for (const { id, daemonVersion, dockerVersion } of machines) {
        const behind: string[] = [];

        if (daemonVersion && daemonVersion !== uncloud) behind.push(`Uncloud ${daemonVersion}`);

        if (dockerVersion && dockerVersion !== docker) behind.push(`Docker ${dockerVersion}`);

        if (behind.length) outdated.set(id, behind);
    }

    return outdated;
}

/** Everything wrong with an Uncloud cluster, the worst first. */
export function clusterProblems({
    clusterId,
    machines,
    issues,
    usage,
    backups,
    caddy,
    notices,
    now,
}: Problems) {
    const items = [...notices];

    for (const issue of issues) {
        // The sidecar's words (client_backend.go) for what the item about older versions explains.
        if (issue === "machine daemon or Docker versions differ") continue;

        // What follows the first colon is an error's own text.
        const [title = issue, ...detail] = issue.split(": ");

        items.push({
            level: title.endsWith(" is down") ? "error" : "warning",
            title,
            detail: detail.join(": "),
        });
    }

    // CPU is left out: it peaks and recovers on its own, full disks and memory don't.
    for (const kind of ["disk", "memory"] as const) {
        for (const level of ["critical", "warning"] as const) {
            const full = machines.filter(
                ({ id }) => usageLevel(kind, usage.get(id)?.[kind].percent ?? null) === level,
            );

            const only = full.length === 1 ? full[0] : undefined;
            const amount = only && usage.get(only.id)?.[kind];
            const names = full.map(({ name }) => name);

            if (full.length)
                items.push({
                    level: level === "critical" ? "error" : "warning",
                    title: `${subject(names, "machines", "is", "are")} ${level === "critical" ? "almost out of" : "running low on"} ${kind}`,
                    detail:
                        amount?.total && amount.used !== null
                            ? `${usedOfTotal(Math.max(0, amount.total - amount.used), amount.total, bytes, "of")} left`
                            : undefined,
                    action: {
                        label: "Show usage",
                        href: `/observability/machines?clusters=${clusterId}${only ? `&machine=${encodeURIComponent(`${clusterId}:${only.id}`)}` : ""}`,
                    },
                });
        }
    }

    const openBackups = { label: "Open backups", href: "?tab=backups" };

    for (const { name, status, error } of backups?.buckets ?? [])
        if (status === "failed")
            items.push({
                level: "error",
                title: `Setting up backup bucket ${name} failed`,
                detail: error ?? undefined,
                action: openBackups,
            });

    const failing = (backups?.volumes ?? []).filter(({ backup }) => backup?.problem);
    const [broken] = failing;

    if (broken)
        items.push({
            level: "error",
            title: subject(
                failing.map(({ volume }) => volume),
                "volumes",
                "isn't being backed up",
                "aren't being backed up",
            ),
            detail:
                failing.length === 1
                    ? `${broken.lastBackupAt ? `Last backup ${ago(broken.lastBackupAt, now)}. ` : ""}${broken.backup?.problem}`
                    : undefined,
            action: openBackups,
        });

    if (caddy) {
        const action = {
            label: "Open Caddy",
            href: clusterServiceHref(clusterId, caddy.resourceId),
        };

        const rejected = caddy.reconciliationErrors.map(({ machine }) => machine);

        if (rejected.length)
            items.push({
                level: "warning",
                title: "Caddy rejected its latest config",
                detail: `${subject(rejected, "machines", "keeps", "keep")} serving the previous one`,
                action,
            });

        if (caddy.monitoring && (caddy.missingMetrics.length || caddy.metricsEndpointOutdated))
            items.push({ level: "warning", title: "HTTP traffic isn't recorded", action });
    }

    const outdated = outdatedVersions(machines);
    const behind = machines.filter(({ id }) => outdated.has(id));

    if (behind.length)
        items.push({
            level: "warning",
            title: `${subject(
                behind.map(({ name }) => name),
                "machines",
                "runs",
                "run",
            )} older versions`,
            detail:
                behind.length === 1
                    ? `${[...outdated.values()].flat().join(" and ")}, behind the others`
                    : undefined,
        });

    return worstFirst(items);
}

/** That Clowder can update Uncloud, for those who may; null when no machine is behind. */
export function updateNotice(machines: Machine[], canManage: boolean): AttentionItem | null {
    if (!canManage || !machines.some(({ daemonVersion }) => isOlderUncloud(daemonVersion)))
        return null;

    return {
        level: "info",
        title: `Uncloud ${UNCLOUD_VERSION} is available`,
        action: { label: "Update", href: "?dialog=update-uncloud" },
    };
}

/** What's missing while a cluster's monitoring doesn't run, and how to get it. */
export function monitoringNotice(
    status: string,
    error: string | null,
    canManage: boolean,
): AttentionItem | null {
    switch (status) {
        case "ready":
            return null;
        case "uninitialized":
            return {
                level: "info",
                title: "Monitoring isn't set up",
                detail: "CPU, memory and disk show here once it is",
                action: canManage
                    ? { label: "Initialize monitoring", href: "?dialog=initialize" }
                    : undefined,
            };
        case "failed":
            return {
                level: "error",
                title: "Setting up monitoring failed",
                detail: error ?? undefined,
                action: { label: "Open settings", href: "?tab=settings" },
            };
        default:
            return {
                level: "info",
                title: "Monitoring is being set up",
                detail: "CPU, memory and disk show here once it's done",
            };
    }
}
