import { appSecret } from "@clowder/config/env";
import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import {
    clusterMonitoring,
    type ClusterKind,
    clusters,
    kubernetesClusters,
} from "@clowder/db/schema/index";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { greptimeProxy } from "@clowder/kubernetes/monitoring";
import { hasSidecar, type SidecarColumns, ucClient } from "@clowder/uncloud";
import { type GreptimeTransport, sidecarTransport, sql } from "@clowder/uncloud/greptime";
import { MONITORING_DATABASE } from "@clowder/uncloud/monitoring-compose";
import { decryptMonitoringPassword } from "@clowder/uncloud/secrets";
import { excludedFilesystemMounts, excludedFilesystemTypes } from "@clowder/uncloud/stored-metrics";
import { eq } from "drizzle-orm";
import * as v from "valibot";

// Two checks and the wait between them have to fit the job's minute.
const QUERY_TIMEOUT_MS = 5_000;

// The share in use that's worth telling, and the one it has to fall below to be over, so a value
// around the limit doesn't notify again and again. CPU peaks and recovers on its own.
const limits = {
    disk: { raise: 0.9, clear: 0.85 },
    memory: { raise: 0.95, clear: 0.9 },
};

type Resource = keyof typeof limits;

type Cluster = SidecarColumns & { id: string; kind: ClusterKind };

/** The share of `resource` in use on a machine, or on one of its filesystems. */
type Sample = { machine: string; device?: string; mounts?: string[]; used: number };

// What comes before the first colon tells issues apart, so it names the filesystem.
const issueText = (resource: Resource, machine: string, mount?: string) =>
    `${machine} is running low on ${resource}${mount ? ` on ${mount}` : ""}: ${limits[resource].raise * 100}% or more is used`;

const ISSUE = /^(?<machine>.+) is running low on (?<resource>disk|memory)\b/u;

export const isUsageIssue = (issue: string) => ISSUE.test(issue);

/** How to reach the cluster's metrics; null when it keeps none, "paused" while they're being set up. */
async function monitoringOf(db: Database, cluster: Cluster) {
    const [row] = await db
        .select({
            initializedAt: clusters.initializedAt,
            password: clusterMonitoring.encryptedPassword,
            capabilities: kubernetesClusters.capabilities,
            kubernetesPassword: kubernetesClusters.monitoringPassword,
        })
        .from(clusters)
        .leftJoin(clusterMonitoring, eq(clusterMonitoring.clusterId, clusters.id))
        .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
        .where(eq(clusters.id, cluster.id));

    const encrypted = cluster.kind === "kubernetes" ? row?.kubernetesPassword : row?.password;

    if (!row || !encrypted) return null;

    const password = () => decryptMonitoringPassword(encrypted, appSecret(), cluster.id);

    if (cluster.kind === "kubernetes") {
        if (!row.capabilities?.observability) return "paused";

        const credentials = await kubernetesCredentials(db, cluster.id);

        if (!credentials) return null;

        return { greptime: greptimeProxy(kubernetesClient(credentials)), password: password() };
    }

    if (!row.initializedAt) return "paused";

    return hasSidecar(cluster)
        ? {
              greptime: sidecarTransport(
                  ucClient(cluster.sidecarUrl, {
                      token: cluster.sidecarToken,
                      certificate: cluster.sidecarCertificate,
                  }),
              ),
              password: password(),
          }
        : null;
}

const memoryRows = v.array(v.tuple([v.string(), v.number()]));

const diskRows = v.array(v.tuple([v.string(), v.number(), v.string(), v.string(), v.string()]));

/**
 * The share of each machine's memory in use, averaged over five minutes, and of each filesystem as
 * last measured. One that stopped reporting counts as it was for an hour, then as gone.
 */
export async function machineUsage(
    greptime: GreptimeTransport,
    password: string,
    clusterId: string,
    signal: AbortSignal,
): Promise<Record<Resource, Sample[]>> {
    // The cluster's ID comes from our own database and is a UUID. A failed scrape stores NaN, which
    // would make the whole average NaN.
    const measured = (metric: string, value: string, columns: string, since: string, filter = "") =>
        `SELECT ${columns}, ${value} AS amount
         FROM ${MONITORING_DATABASE}."${metric}"
         WHERE customer_id = '${clusterId}' AND greptime_timestamp >= now() - INTERVAL '${since}'
             AND NOT isnan(greptime_value) ${filter}
         GROUP BY ${columns}`;

    const average = (metric: string) =>
        measured(metric, "avg(greptime_value)", "machine_id", "5 minutes");

    const filesystem = "machine_id, device, fstype, mountpoint";

    // Images some systems mount read-only are always full.
    const filesystems = `AND NOT regexp_like(fstype, '${excludedFilesystemTypes}')
         AND NOT regexp_like(fstype, '^(erofs|udf|fuse[.].*)$')
         AND NOT regexp_like(mountpoint, '${excludedFilesystemMounts}')`;

    const latest = (metric: string) =>
        measured(
            metric,
            "last_value(greptime_value ORDER BY greptime_timestamp)",
            filesystem,
            "1 hour",
            filesystems,
        );

    const [memory, filesystemRows] = await Promise.all([
        sql(
            greptime,
            password,
            `SELECT a.machine_id, 1 - a.amount / t.amount
             FROM (${average("node_memory_MemAvailable_bytes")}) a
             JOIN (${average("node_memory_MemTotal_bytes")}) t ON a.machine_id = t.machine_id
             WHERE t.amount > 0`,
            signal,
        ),
        sql(
            greptime,
            password,
            `SELECT a.machine_id, 1 - a.amount / s.amount, a.device, a.fstype, a.mountpoint
             FROM (${latest("node_filesystem_avail_bytes")}) a
             JOIN (${latest("node_filesystem_size_bytes")}) s
                 ON a.machine_id = s.machine_id AND a.device = s.device
                 AND a.fstype = s.fstype AND a.mountpoint = s.mountpoint
             WHERE s.amount > 0`,
            signal,
        ),
    ]);

    // A device can be mounted in several places, which all are as full.
    const devices = Map.groupBy(v.parse(diskRows, filesystemRows), ([machine, , device, fstype]) =>
        JSON.stringify([machine, device, fstype]),
    );

    return {
        memory: v.parse(memoryRows, memory).map(([machine, used]) => ({ machine, used })),
        disk: Array.from(devices.values(), (rows) => ({
            machine: rows[0]![0],
            device: rows[0]![2],
            mounts: rows.map(([, , , , mount]) => mount).toSorted(),
            used: Math.max(...rows.map(([, used]) => used)),
        })),
    };
}

/** The issues `samples` make, next to the `stored` ones that nothing is known about. */
export function usageIssuesOf(
    resource: Resource,
    samples: Sample[],
    stored: string[],
    /** The names of the cluster's machines; null when they aren't known. */
    machines: ReadonlySet<string> | null,
) {
    const { raise, clear } = limits[resource];
    const sampled = new Set(samples.map(({ machine }) => machine));

    const low = samples.flatMap(({ machine, mounts = [], used }) => {
        // Named as before, whatever else the device was mounted on since.
        const names = [undefined, ...mounts].map((mount) => issueText(resource, machine, mount));
        const known = names.find((text) => stored.includes(text));

        return used >= (known ? clear : raise)
            ? [known ?? issueText(resource, machine, mounts[0])]
            : [];
    });

    const unknown = stored.filter((issue) => {
        const { machine = "", resource: about } = ISSUE.exec(issue)?.groups ?? {};

        if (about !== resource || sampled.has(machine)) return false;

        // Without any samples it's the monitoring that's down.
        return samples.length === 0 || machines?.has(machine) === true;
    });

    return [...new Set([...low, ...unknown])];
}

/**
 * The cluster's machines that are running out of disk or memory, going by its metrics. Not knowing
 * isn't recovering: while its metrics can't be read, the `stored` issues stay.
 */
export async function usageIssues(
    db: Database,
    cluster: Cluster,
    machines: { id: string; name: string }[],
    stored: string[],
    signal: AbortSignal,
): Promise<string[]> {
    const kept = stored.filter(isUsageIssue);
    const monitoring = await monitoringOf(db, cluster);

    if (monitoring === null) return [];

    if (monitoring === "paused") return kept;

    try {
        const usage = await machineUsage(
            monitoring.greptime,
            monitoring.password,
            cluster.id,
            AbortSignal.any([signal, AbortSignal.timeout(QUERY_TIMEOUT_MS)]),
        );

        // Kubernetes metrics carry the node's name, and its exporter measures from inside a container,
        // where the mounts' paths mean something else, so its disks go by their device.
        const names =
            cluster.kind === "kubernetes"
                ? null
                : new Map(machines.map(({ id, name }) => [id, name]));

        const named = (samples: Sample[]) =>
            samples.flatMap(({ machine, device, mounts, used }) => {
                if (!names) return [{ machine, mounts: device ? [device] : undefined, used }];

                const name = names.get(machine);

                // It left the cluster, but its last samples are recent.
                return name === undefined ? [] : [{ machine: name, mounts, used }];
            });

        const present = names && new Set(names.values());

        return (["disk", "memory"] as const).flatMap((resource) =>
            usageIssuesOf(resource, named(usage[resource]), kept, present),
        );
    } catch {
        signal.throwIfAborted();

        return kept;
    }
}
