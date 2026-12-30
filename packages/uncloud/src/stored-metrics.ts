/**
 * Which host and container metrics a cluster keeps: all of them, for the user's own Grafana, or
 * only the ones Clowder charts, about a tenth. Exporters users add are always kept whole.
 */
export const storedMetrics = ["all", "charted"] as const;

export type StoredMetrics = (typeof storedMetrics)[number];

/** What a newly set up cluster keeps unless told otherwise. */
export const DEFAULT_STORED_METRICS: StoredMetrics = "charted";

/** A cluster's choice; clusters set up before there was one keep everything. */
export function storedMetricsOf(
    config: { storedMetrics?: string } | null | undefined,
): StoredMetrics {
    return storedMetrics.find((kept) => kept === config?.storedMetrics) ?? "all";
}

/** What Alloy keeps, matched against the whole name. A new chart needs its metric here. */
export const storedMetricsPattern: Record<StoredMetrics, string> = {
    all: ".*",
    charted: [
        "up",
        "node_cpu_seconds_total",
        "node_memory_(MemTotal|MemAvailable)_bytes",
        "node_filesystem_(size|avail)_bytes",
        "node_network_(receive|transmit)_bytes_total",
        "node_disk_(read|written)_bytes_total",
        "node_pressure_(cpu|io|memory)_waiting_seconds_total",
        "node_load1",
        "node_uname_info",
        "container_cpu_usage_seconds_total",
        "container_memory_working_set_bytes",
        "container_network_(receive|transmit)_bytes_total",
        "container_fs_(reads|writes)_bytes_total",
    ].join("|"),
};

/** Memory-backed and virtual mounts aren't disk capacity. Keep other filesystem types discoverable. */
export const excludedFilesystemTypes =
    "^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$";

/** Boot partitions aren't application storage. Keep root and data mounts regardless of device name. */
export const excludedFilesystemMounts = "^/boot($|/.*)";
