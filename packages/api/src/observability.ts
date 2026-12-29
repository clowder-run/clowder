import * as v from "valibot";

export const rangePresets = ["1h", "6h", "12h", "24h", "3d", "7d", "14d", "30d"] as const;

export type RangePreset = (typeof rangePresets)[number];

export type ObservabilityRange = RangePreset | { from: number; to: number };

export const ranges: Record<RangePreset, number> = {
    "1h": 3600,
    "6h": 21600,
    "12h": 43200,
    "24h": 86400,
    "3d": 259200,
    "7d": 604800,
    "14d": 1209600,
    "30d": 2592000,
};

export type MetricPoint = { time: number; value: number | null };

/** `container` is the Docker container name for per-container service metrics, otherwise empty. */
export type MetricSeries = {
    machineId: string;
    serviceId: string;
    container: string;
    device?: string;
    mountpoint?: string;
    fstype?: string;
    /** CPU mode such as "user" or "iowait", for the cpuMode chart. */
    mode?: string;
    /** HTTP status class such as "2xx", for the raw HTTP host series. */
    statusClass?: string;
    /** Ingress hostname, for the raw HTTP host series. */
    host?: string;
    /** Histogram bucket bound ("0.1", "+Inf"), for the raw HTTP latency buckets. */
    le?: string;
    points: MetricPoint[];
};

export const metricNames = [
    "cpu",
    "cpuMode",
    "cores",
    "memory",
    "memoryTotal",
    "disk",
    "diskTotal",
    "filesystemUsed",
    "filesystemTotal",
    "networkIn",
    "networkOut",
    "diskRead",
    "diskWrite",
    "cpuPressure",
    "ioPressure",
    "memoryPressure",
    "load",
    "serviceCpu",
    "serviceMemory",
    "serviceNetworkIn",
    "serviceNetworkOut",
] as const;

export type MetricName = (typeof metricNames)[number];

/**
 * Wire format of a series: samples on the `start + i * step` grid (seconds), so timestamps aren't
 * sent per point. `unpackSeries` turns it back into points.
 */
export type PackedMetricSeries = Omit<MetricSeries, "points"> & {
    start: number;
    step: number;
    values: (number | null)[];
    /** The newest sample, on the scrape grid after the last step, so long ranges stay current. */
    latest?: [time: number, value: number | null];
};

export function unpackSeries({
    start,
    step,
    values,
    latest,
    ...labels
}: PackedMetricSeries): MetricSeries {
    const points = values.map((value, index) => ({ time: (start + index * step) * 1000, value }));

    if (latest) points.push({ time: latest[0] * 1000, value: latest[1] });

    return { ...labels, points };
}

/** What tells two series of one metric apart. */
export function seriesKey(series: Omit<MetricSeries, "points">) {
    return JSON.stringify([
        series.machineId,
        series.serviceId,
        series.container,
        series.device,
        series.mountpoint,
        series.fstype,
        series.mode,
        series.statusClass,
        series.host,
        series.le,
    ]);
}

function sampleOf(series: PackedMetricSeries): [number, number | null] {
    return [series.start, series.values[0] ?? null];
}

/** Series fetched on the step grid, each given its sample at the newest scrape from `head`. */
export function withLatest(grid: PackedMetricSeries[], head: PackedMetricSeries[]) {
    const latest = new Map(
        head.flatMap((series): [string, PackedMetricSeries][] =>
            series.values[0] === undefined ? [] : [[seriesKey(series), series]],
        ),
    );

    const result = grid.map((series) => {
        const sample = latest.get(seriesKey(series));
        latest.delete(seriesKey(series));

        return sample ? { ...series, latest: sampleOf(sample) } : series;
    });

    // A series that only just appeared has nothing on the grid yet.
    for (const sample of latest.values())
        result.push({ ...sample, values: [], latest: sampleOf(sample) });

    return result;
}

/** Point budgets a chart can ask for: sparklines need few, full charts about one per few pixels. */
export const chartPoints = [24, 120] as const;

export type ChartPoints = (typeof chartPoints)[number];

/** `latest` is the newest scrape, which the step grid trails by up to a step. */
export type MetricWindow = {
    start: number;
    end: number;
    step: number;
    duration: number;
    latest: number;
};

/**
 * A range with at most `points` samples (like Grafana's maxDataPoints), on absolute multiples of
 * the step, a multiple of the scrape interval. A fixed grid lets the browser keep what it has and
 * fetch only the newest samples; the newest one trails now by up to a step, as in Grafana.
 */
export function metricWindow(
    range: ObservabilityRange,
    interval: number,
    points: ChartPoints = 120,
    nowSeconds = Date.now() / 1000,
): MetricWindow {
    const to = range instanceof Object ? Math.min(nowSeconds, range.to) : nowSeconds;
    const span = range instanceof Object ? Math.max(60, to - range.from) : ranges[range];
    const step = Math.max(interval, Math.ceil(span / points / interval) * interval);
    const end = Math.floor(to / step) * step;
    const start = end - Math.ceil(span / step) * step;

    return {
        start,
        end,
        step,
        duration: end - start,
        latest: Math.floor(to / interval) * interval,
    };
}

/**
 * Where a fetch for a browser that already has samples up to `after` (seconds) starts: two steps
 * back, to redo the newest points while their rate windows are still filling, and never outside
 * the window. Without `after` it is the whole window.
 */
export function resumeAt(window: MetricWindow, after?: number) {
    if (after === undefined) return window.start;
    const resume = Math.floor(after / window.step) * window.step - 2 * window.step;

    return Math.min(window.end, Math.max(window.start, resume));
}

export const httpMetricNames = [
    "httpRequests",
    "httpErrors",
    "httpLatency",
    "httpLatencyP50",
    "httpLatencyP99",
] as const;

/**
 * Raw per-host Caddy series for the HTTP traffic page, which maps hosts to services and works out
 * every figure in the browser. Resource pages chart httpMetricNames, summed per service here.
 */
export const httpTrafficMetricNames = [
    "httpHostStatus",
    "httpHostBytes",
    "httpHostBuckets",
] as const;

export type HttpMetricName =
    | (typeof httpMetricNames)[number]
    | (typeof httpTrafficMetricNames)[number];

/**
 * A volume's disk size, from the sidecar's `clowder_volume_size_bytes`, and the disk throughput of
 * the services that mount it, from cAdvisor's per-container counters. Docker volumes aren't
 * separate mounts, so no throughput is measured per volume itself.
 */
export const volumeMetricNames = ["volumeSize", "volumeRead", "volumeWrite"] as const;

export type VolumeMetricName = (typeof volumeMetricNames)[number];

const promRegex = (name: string) => name.replaceAll(/[^A-Za-z0-9_-]/gu, "\\$&");

/**
 * Series are labelled with the deployed names (`<slug>-<name>`), so no service lookup is needed.
 * The name goes in `container_label_uncloud_service_id`, the label every chart already groups by.
 */
export function volumeMetricQueries(
    clusterId: string,
    step: number,
    /** Seconds between scrapes on this cluster; rate() windows span at least four. */
    interval: number,
    prefix: string | undefined,
    volume: string,
    services: string[],
    pinned?: string,
): Record<VolumeMetricName, string> {
    const scope = `customer_id=${JSON.stringify(clusterId)}`;
    const deployed = (name: string) => (prefix ? `${prefix}-${name}` : name);
    const names = services.map((name) => promRegex(deployed(name))).join("|");
    const window = `${Math.max(4 * interval, step * 2)}s`;

    const rate = (metric: string) =>
        `label_replace(sum by (machine_id, container_label_uncloud_service_name, name) (rate(${metric}{${scope},container_label_uncloud_service_name=~${JSON.stringify(names)}}[${window}])), "container_label_uncloud_service_id", "$1", "container_label_uncloud_service_name", "(.*)")`;

    return {
        volumeSize: `label_replace(max by (machine_id, volume) (clowder_volume_size_bytes{${scope},volume=${JSON.stringify(pinned ?? deployed(volume))}}), "container_label_uncloud_service_id", "$1", "volume", "(.*)")`,
        volumeRead: rate("container_fs_reads_bytes_total"),
        volumeWrite: rate("container_fs_writes_bytes_total"),
    };
}

export const dnsMetricNames = ["dnsQueries", "dnsErrors", "dnsAvailability"] as const;

export type DnsMetricName = (typeof dnsMetricNames)[number];

export type MachineMetricName = MetricName | DnsMetricName;

export const postgresMetricNames = [
    "postgresConnections",
    "postgresMaxConnections",
    "postgresTransactions",
    "postgresCacheHit",
    "postgresSize",
] as const;

export type PostgresMetricName = (typeof postgresMetricNames)[number];

/** Tables postgres-exporter's default collectors create once Alloy scrapes the first sample. */
export const postgresMetricTables = [
    "pg_stat_database_numbackends",
    "pg_settings_max_connections",
    "pg_stat_database_xact_commit",
    "pg_stat_database_xact_rollback",
    "pg_stat_database_blks_hit",
    "pg_stat_database_blks_read",
    "pg_database_size_bytes",
] as const;

/** postgres-exporter series, scoped to the exporter services Alloy tagged with their Uncloud service ID. */
export function postgresMetricQueries(
    clusterId: string,
    step: number,
    /** Seconds between scrapes on this cluster; rate() windows span at least four. */
    interval: number,
    serviceIds: string[],
): Record<PostgresMetricName, string> {
    // IDs are validated at the procedure boundary; JSON quoting also escapes PromQL strings.
    const scope = `customer_id=${JSON.stringify(clusterId)},container_label_uncloud_service_id=~${JSON.stringify(serviceIds.join("|"))}`;
    // Template databases are never connected to and only add noise to sizes.
    const databases = `${scope},datname!~"template.*"`;
    const window = `${Math.max(4 * interval, step * 2)}s`;

    const rate = (metric: string) =>
        `sum by (machine_id) (rate(${metric}{${databases}}[${window}]))`;

    const blocks = `${rate("pg_stat_database_blks_hit")} + ${rate("pg_stat_database_blks_read")}`;

    return {
        postgresConnections: `sum by (machine_id) (pg_stat_database_numbackends{${databases}})`,
        postgresMaxConnections: `max by (machine_id) (pg_settings_max_connections{${scope}})`,
        postgresTransactions: `${rate("pg_stat_database_xact_commit")} + ${rate("pg_stat_database_xact_rollback")}`,
        // An idle database reads no blocks, which leaves a gap rather than a misleading 0%.
        postgresCacheHit: `100 * ${rate("pg_stat_database_blks_hit")} / (${blocks})`,
        postgresSize: `sum by (machine_id) (pg_database_size_bytes{${databases}})`,
    };
}

/** Same order as `postgresMetricNames`, so the metrics view charts either engine alike. */
export const mysqlMetricNames = [
    "mysqlConnections",
    "mysqlMaxConnections",
    "mysqlQueries",
    "mysqlCacheHit",
    "mysqlSize",
] as const;

export type MysqlMetricName = (typeof mysqlMetricNames)[number];

/**
 * Tables mysqld-exporter's default collectors create once Alloy scrapes the first sample.
 * `mysqlSize` reads one more, which only `--collect.info_schema.schema_size` creates.
 */
export const mysqlMetricTables = [
    "mysql_global_status_threads_connected",
    "mysql_global_variables_max_connections",
    "mysql_global_status_queries",
    "mysql_global_status_innodb_buffer_pool_read_requests",
    "mysql_global_status_innodb_buffer_pool_reads",
] as const;

/** mysqld-exporter series, scoped like `postgresMetricQueries`. */
export function mysqlMetricQueries(
    clusterId: string,
    step: number,
    /** Seconds between scrapes on this cluster; rate() windows span at least four. */
    interval: number,
    serviceIds: string[],
): Record<MysqlMetricName, string> {
    const scope = `customer_id=${JSON.stringify(clusterId)},container_label_uncloud_service_id=~${JSON.stringify(serviceIds.join("|"))}`;
    const window = `${Math.max(4 * interval, step * 2)}s`;

    const rate = (metric: string) => `sum by (machine_id) (rate(${metric}{${scope}}[${window}]))`;

    return {
        mysqlConnections: `sum by (machine_id) (mysql_global_status_threads_connected{${scope}})`,
        mysqlMaxConnections: `max by (machine_id) (mysql_global_variables_max_connections{${scope}})`,
        mysqlQueries: rate("mysql_global_status_queries"),
        // `innodb_buffer_pool_reads` are the logical reads that missed the pool and hit disk.
        mysqlCacheHit: `100 * (1 - ${rate("mysql_global_status_innodb_buffer_pool_reads")} / ${rate("mysql_global_status_innodb_buffer_pool_read_requests")})`,
        mysqlSize: `sum by (machine_id) (mysql_info_schema_schema_size_bytes{${scope}})`,
    };
}

export function dnsMetricQueries(
    clusterId: string,
    step: number,
    interval: number,
): Record<DnsMetricName, string> {
    const scope = `customer_id=${JSON.stringify(clusterId)},job="prometheus.scrape.uncloud"`;
    const window = Math.max(4 * interval, step * 2);

    return {
        dnsQueries: `sum by (machine_id) (rate(uncloud_dns_query_total{${scope}}[${window}s]))`,
        dnsErrors: `(sum by (machine_id) (rate(uncloud_dns_query_total{${scope},status="err"}[${window}s]))) or (0 * sum by (machine_id) (rate(uncloud_dns_query_total{${scope}}[${window}s])))`,
        // `up` is binary scrape health, not an availability percentage. Preserve any failure
        // inside each chart interval instead of dropping it when a long range is downsampled.
        dnsAvailability: `min by (machine_id) (min_over_time(up{${scope}}[${step}s]))`,
    };
}

/** Limits are null when the container is unlimited. */
export type ObservabilityContainer = {
    id: string;
    name: string;
    /** The image reference as written in the Compose file, e.g. `postgres:18-alpine`. */
    image: string;
    machineId: string;
    machineName: string;
    running: boolean;
    state: string;
    health: string | null;
    restarts: number;
    oomKilled: boolean;
    startedAt: string | null;
    createdAt?: string;
    memoryLimit: number | null;
    cpuLimit: number | null;
};

export type ObservabilityService = {
    id: string;
    name: string;
    resource: { projectId: string; resourceId: string; name: string } | null;
    /** Resolved group or resource icon URL; null when neither has one. */
    icon: string | null;
    containers: ObservabilityContainer[];
};

/** Repository name without registry, namespace, tag, or digest: `docker.io/library/postgres:18` → `postgres`. */
function imageRepository(image: string) {
    const [reference = ""] = image.split("@");

    return reference.split("/").at(-1)?.split(":")[0] ?? "";
}

/** Server and exporter images per engine with database metrics, by repository name. */
const databaseImages = {
    postgres: {
        servers: ["postgres", "timescaledb", "postgis"],
        exporters: ["postgres-exporter", "postgres_exporter"],
    },
    mysql: {
        servers: ["mysql", "mariadb", "percona-server"],
        exporters: ["mysqld-exporter", "mysqld_exporter"],
    },
};

export type MetricsEngine = keyof typeof databaseImages;

const metricsEngines: MetricsEngine[] = ["postgres", "mysql"];

/** The engine whose database server this image runs, e.g. `timescale/timescaledb:2` → `postgres`. */
export function databaseServerEngine(image: string) {
    return metricsEngines.find((engine) =>
        databaseImages[engine].servers.includes(imageRepository(image)),
    );
}

/** The engine whose exporter this image runs. */
export function databaseExporterEngine(image: string) {
    return metricsEngines.find((engine) =>
        databaseImages[engine].exporters.includes(imageRepository(image)),
    );
}

/** The name of a database server's or exporter's image, without its registry or tag; else empty. */
export function databaseImageName(image: string) {
    return databaseServerEngine(image) || databaseExporterEngine(image)
        ? imageRepository(image)
        : "";
}

/** Whether the service runs postgres-exporter. */
export function isPostgresExporter(service: ObservabilityService) {
    return service.containers.some(
        (container) => databaseExporterEngine(container.image) === "postgres",
    );
}

/** Postgres metrics exist when services run both a Postgres server and postgres-exporter next to it. */
export function hasPostgresExporter(services: ObservabilityService[]) {
    return (
        services.some((service) =>
            service.containers.some(
                (container) => databaseServerEngine(container.image) === "postgres",
            ),
        ) && services.some(isPostgresExporter)
    );
}

/** Whether the service runs mysqld-exporter. */
export function isMysqlExporter(service: ObservabilityService) {
    return service.containers.some(
        (container) => databaseExporterEngine(container.image) === "mysql",
    );
}

/** MySQL metrics exist when services run both a MySQL or MariaDB server and mysqld-exporter next to it. */
export function hasMysqlExporter(services: ObservabilityService[]) {
    return (
        services.some((service) =>
            service.containers.some(
                (container) => databaseServerEngine(container.image) === "mysql",
            ),
        ) && services.some(isMysqlExporter)
    );
}

export type ClusterObservability = {
    available: boolean;
    reason?: "uninitialized" | "unreachable";
    start: number;
    end: number;
    step: number;
    machines: { id: string; name: string; state: string }[];
    services: ObservabilityService[];
    metrics: Partial<Record<MachineMetricName, MetricSeries[]>>;
    unavailable: string[];
    totals?: Partial<Record<MachineMetricName, MetricSeries[]>>;
};

/** Uncloud service IDs are hex; the pattern also keeps them safe inside a PromQL regex matcher. */
export const serviceIdPattern = /^[\w-]+$/;

/** Memory-backed and virtual mounts aren't disk capacity. Keep other filesystem types discoverable. */
export const excludedFilesystemTypes =
    "^(autofs|aufs|binfmt_misc|bpf|cgroup2?|configfs|debugfs|devpts|devtmpfs|fusectl|hugetlbfs|iso9660|mqueue|nsfs|overlay|proc|procfs|pstore|ramfs|rpc_pipefs|securityfs|selinuxfs|squashfs|sysfs|tmpfs|tracefs)$";

/** Boot partitions aren't application storage. Keep root and data mounts regardless of device name. */
export const excludedFilesystemMounts = "^/boot($|/.*)";

/**
 * What a cluster kind's container series are labelled with. On Uncloud, cAdvisor carries the
 * service ID itself. On Kubernetes a service is a resource: series name only their pod, and
 * kube-state-metrics' `kube_pod_labels` gives each pod's `clowder.run/resource` label.
 */
export type SeriesLabels = {
    /** The service ID every series is grouped by. */
    service: string;
    /** Tells a service's containers apart: Docker's container name, or the pod. */
    container: string;
    /** Kubernetes: the project namespaces the services run in, which the join is limited to. */
    namespaces?: string[];
};

export const uncloudLabels: SeriesLabels = {
    service: "container_label_uncloud_service_id",
    container: "name",
};

export function kubernetesLabels(namespaces: string[]): SeriesLabels {
    return { service: "label_clowder_run_resource", container: "pod", namespaces };
}

export function metricQueries(
    clusterId: string,
    step: number,
    /** Seconds between scrapes on this cluster; rate() windows span at least four. */
    interval: number,
    serviceIds: string[] = [],
    labels = uncloudLabels,
): Record<MetricName, string> {
    // IDs are validated at the procedure boundary; JSON quoting also escapes PromQL strings.
    const scope = `customer_id=${JSON.stringify(clusterId)}`;

    const services = serviceIds.length
        ? `${labels.service}=~${JSON.stringify(serviceIds.join("|"))}`
        : `${labels.service}!=""`;

    const window = `${Math.max(4 * interval, step * 2)}s`;
    const host = (metric: string, extra = "") => `${metric}{${scope}${extra}}`;

    const rate = (metric: string, extra = "") =>
        `sum by (machine_id) (rate(${host(metric, extra)}[${window}]))`;

    const gauge = (metric: string, extra = "") => `max by (machine_id) (${host(metric, extra)})`;

    // `metric`'s series per container, with the service label, counters as rates.
    const containers = (metric: string, counter: boolean) => {
        const value = (selector: string) => (counter ? `rate(${selector}[${window}])` : selector);

        if (!labels.namespaces) return value(host(metric, `,${services}`));

        // A pod's resource comes from kube_pod_labels. The namespace is Clowder's, the label the
        // user's manifests', so both have to match. GreptimeDB labels a join's result with the
        // right side's labels, so that side is aggregated down to the ones the join needs.
        const namespaces = `namespace=~${JSON.stringify(labels.namespaces.join("|"))}`;

        return `${value(host(metric, `,${namespaces}`))} * on (namespace, pod) group_left (${labels.service}) max by (namespace, pod, ${labels.service}) (kube_pod_labels{${scope},${namespaces},${services}})`;
    };

    // Per container (cAdvisor's `name` label); service totals are summed client-side.
    // `max` first keeps one copy of each series when two collectors report the same container
    // (they differ only in labels like `instance`); `interface` stays so per-NIC traffic still sums.
    const service = (metric: string, counter = false) => {
        const container = `machine_id, ${labels.service}, ${labels.container}`;

        return `sum by (${container}) (max by (${container}, interface) (${containers(metric, counter)}))`;
    };

    // Exclude guest modes (already included in user/nice) and virtual host interfaces to avoid double counting.
    // `uncloud` is the WireGuard mesh, whose traffic is already counted on the physical NIC.
    // On Kubernetes, CNI bridges, overlays and tunnels carry pod traffic the node's NIC counts too.
    const cni = labels.namespaces
        ? "|cni.*|flannel.*|cali.*|cilium.*|lxc.*|tunl.*|vxlan.*|weave.*|kube-.*|nodelocaldns"
        : "";

    const interfaces = `,device!~"lo|veth.*|docker.*|br-.*|virbr.*|uncloud|uc.*|wg.*${cni}"`;
    const disks = ',device!~"loop.*|ram.*|dm-.*"';

    const filesystem = (metric: string) =>
        host(
            metric,
            `,fstype!~${JSON.stringify(excludedFilesystemTypes)},mountpoint!~${JSON.stringify(excludedFilesystemMounts)}`,
        );

    // A filesystem can have several bind mounts. Count its capacity once per device, not per mount.
    const disk = (metric: string) =>
        `sum by (machine_id) (max by (machine_id, device, fstype) (${filesystem(metric)}))`;

    const mounted = (metric: string) =>
        `max by (machine_id, device, mountpoint, fstype) (${filesystem(metric)})`;

    return {
        cpu: `100 * ${rate("node_cpu_seconds_total", ',mode!~"idle|guest|guest_nice"')}`,
        cpuMode: `100 * sum by (machine_id, mode) (rate(${host("node_cpu_seconds_total", ',mode!~"idle|guest|guest_nice"')}[${window}]))`,
        cores: `count by (machine_id) (${host("node_cpu_seconds_total", ',mode="idle"')})`,
        memory: `${gauge("node_memory_MemTotal_bytes")} - ${gauge("node_memory_MemAvailable_bytes")}`,
        memoryTotal: gauge("node_memory_MemTotal_bytes"),
        disk: `${disk("node_filesystem_size_bytes")} - ${disk("node_filesystem_avail_bytes")}`,
        diskTotal: disk("node_filesystem_size_bytes"),
        filesystemUsed: `${mounted("node_filesystem_size_bytes")} - ${mounted("node_filesystem_avail_bytes")}`,
        filesystemTotal: mounted("node_filesystem_size_bytes"),
        networkIn: rate("node_network_receive_bytes_total", interfaces),
        networkOut: rate("node_network_transmit_bytes_total", interfaces),
        diskRead: rate("node_disk_read_bytes_total", disks),
        diskWrite: rate("node_disk_written_bytes_total", disks),
        // Pressure stall information: the percent of time some task waited on the resource.
        cpuPressure: `100 * ${rate("node_pressure_cpu_waiting_seconds_total")}`,
        ioPressure: `100 * ${rate("node_pressure_io_waiting_seconds_total")}`,
        memoryPressure: `100 * ${rate("node_pressure_memory_waiting_seconds_total")}`,
        load: gauge("node_load1"),
        serviceCpu: `100 * ${service("container_cpu_usage_seconds_total", true)}`,
        serviceMemory: service("container_memory_working_set_bytes"),
        serviceNetworkIn: service("container_network_receive_bytes_total", true),
        serviceNetworkOut: service("container_network_transmit_bytes_total", true),
    };
}

const hostnamePattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Ingress hostnames from Uncloud's `uncloud.service.ports` label
 * (`[hostname:][published:]container/protocol`, comma-separated). Host-mode ports have no hostname.
 */
export function serviceHosts(label: string | undefined) {
    const hosts = new Set<string>();

    for (const port of label?.split(",") ?? []) {
        const [address = "", protocol] = port.trim().split("/");
        const first = address.split(":")[0]?.toLowerCase() ?? "";

        if ((protocol === "http" || protocol === "https") && hostnamePattern.test(first))
            hosts.add(first);
    }

    return [...hosts];
}

// caddy_http_requests_total has no status code, so requests are counted from the histogram.
const caddyRequests = "caddy_http_request_duration_seconds_count";

const caddyBuckets = "caddy_http_request_duration_seconds_bucket";

const caddyBytes = "caddy_http_response_size_bytes_sum";

/** Counted by Alloy from Caddy's access logs, with country, client, and proto labels. */
export const visitorRequests = "loki_process_custom_http_visitor_requests_total";

/** Every table the HTTP traffic charts and summary query. */
export const caddyMetricTables = [caddyRequests, caddyBuckets, caddyBytes] as const;

type Selector = (metric: string, extra?: string) => string;

// Hostnames match hostnamePattern, so escaping dots is the only regex quoting needed.
function hostMatcher(clusterId: string, names: string[]) {
    return `customer_id=${JSON.stringify(clusterId)},host=~${JSON.stringify(names.map((name) => name.replaceAll(".", "\\.")).join("|"))}`;
}

/** Selects Caddy series for these hosts. Sites always run as a subroute, which leaves out automatic HTTP-to-HTTPS redirects. */
function caddySelector(clusterId: string, names: string[]): Selector {
    return (metric, extra = "") =>
        `${metric}{${hostMatcher(clusterId, names)},handler="subroute"${extra}}`;
}

function routedHosts(hosts: Map<string, string[]>) {
    return [...hosts].filter(([, names]) => names.length);
}

/**
 * One Caddy query covers every selected host, grouped by host, and each service's series is
 * summed from its hosts in parseServiceSeries. That is one scan instead of one `or` branch per
 * service, which GreptimeDB evaluates several times slower. (Tagging hosts with label_replace in
 * PromQL is not an option: GreptimeDB rewrites the label on series that don't match.)
 */
export type HttpQuery = {
    query: string;
    /** Series carry `host` and are summed into one series per service; otherwise kept as is. */
    perHost: boolean;
    /** The per-host series are `le` buckets, and each service gets this quantile of their sum. */
    quantile?: number;
    /** Returns every host's `le` buckets, so it is queried a few hosts at a time (hostGroups). */
    batched?: boolean;
};

/**
 * Splits services into groups of at most `limit` hostnames (a service is never split). A latency
 * chart returns ~12 `le` series per host, ~55 KB at 120 points, so it is queried a group at a time
 * to stay under the sidecar's 1 MiB response cap.
 */
export function hostGroups(hosts: Map<string, string[]>, limit = 8) {
    const groups: Map<string, string[]>[] = [];
    let group = new Map<string, string[]>();
    let size = 0;

    for (const [serviceId, names] of routedHosts(hosts)) {
        if (size && size + names.length > limit) {
            groups.push(group);
            group = new Map();
            size = 0;
        }

        group.set(serviceId, names);
        size += names.length;
    }

    if (size) groups.push(group);

    return groups;
}

/** HTTP metrics are Caddy's own per-host metrics, pushed over OTLP through Alloy. */
export function httpQueries(
    clusterId: string,
    step: number,
    /** Seconds between scrapes on this cluster; rate() windows span at least four. */
    interval: number,
    hosts: Map<string, string[]>,
): Record<HttpMetricName, HttpQuery> | null {
    const names = routedHosts(hosts).flatMap(([, list]) => list);

    if (!names.length) return null;
    const window = `${Math.max(4 * interval, step * 2)}s`;
    const select = caddySelector(clusterId, names);
    const rate = (metric: string, extra?: string) => `rate(${select(metric, extra)}[${window}])`;

    const latency = (quantile: number): HttpQuery => ({
        query: `sum by (host, le) (${rate(caddyBuckets)})`,
        perHost: true,
        quantile,
        batched: true,
    });

    return {
        httpRequests: { query: `sum by (host) (${rate(caddyRequests)})`, perHost: true },
        // `or … * 0` reports 0 instead of a gap while a host has traffic but no 5xx series yet.
        httpErrors: {
            query: `sum by (host) (${rate(caddyRequests, ',code=~"5.."')}) or sum by (host) (${rate(caddyRequests)}) * 0`,
            perHost: true,
        },
        httpLatency: latency(0.95),
        httpLatencyP50: latency(0.5),
        httpLatencyP99: latency(0.99),
        // Raw per host: the HTTP traffic page sums them per service and takes quantiles itself.
        httpHostStatus: {
            query: `sum by (host, status_class) (label_replace(${rate(caddyRequests)}, "status_class", "\${1}xx", "code", "([1-5]).."))`,
            perHost: false,
        },
        httpHostBytes: { query: `sum by (host) (${rate(caddyBytes)})`, perHost: false },
        httpHostBuckets: {
            query: `sum by (host, le) (${rate(caddyBuckets)})`,
            perHost: false,
            batched: true,
        },
    };
}

/** Requests over the whole range by country, client and protocol, evaluated once at its end. */
export function visitorsQuery(clusterId: string, duration: number, hosts: Map<string, string[]>) {
    const names = routedHosts(hosts).flatMap(([, list]) => list);

    if (!names.length) return null;

    return `sum by (country, client, proto) (increase(${visitorRequests}{${hostMatcher(clusterId, names)}}[${duration}s]))`;
}

const samples = v.array(v.tuple([v.pipe(v.number(), v.finite()), v.string()]));

const matrix = v.object({
    status: v.literal("success"),
    data: v.object({
        resultType: v.literal("matrix"),
        result: v.array(
            v.object({
                metric: v.record(v.string(), v.string()),
                values: samples,
            }),
        ),
    }),
});

/** Samples on the `start + i * step` grid, with missing and non-finite ones as null. */
function onGrid(samples: [number, string][], start: number, end: number, step: number) {
    const byTime = new Map(samples);
    const values: (number | null)[] = [];

    for (let time = start; time <= end; time += step) {
        const raw = byTime.get(time);
        const value = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
        values.push(Number.isFinite(value) ? value : null);
    }

    return values;
}

// Four significant digits exceed what charts and the one-decimal labels can show.
function chartValue(value: number | null) {
    return value === null ? null : Number(Math.max(0, value).toPrecision(4));
}

/** Preserve missing samples as gaps, including disappeared machines and non-finite Prometheus values. */
export function parseMetricSeries(
    text: string,
    start: number,
    end: number,
    step: number,
    labels = uncloudLabels,
): PackedMetricSeries[] {
    return v.parse(matrix, JSON.parse(text)).data.result.map(({ metric, ...series }) => {
        const values = onGrid(series.values, start, end, step).map(chartValue);

        return {
            machineId: metric.machine_id ?? "",
            serviceId: metric[labels.service] ?? "",
            container: metric[labels.container] ?? "",
            device: metric.device,
            mountpoint: metric.mountpoint,
            fstype: metric.fstype,
            mode: metric.mode,
            statusClass: metric.status_class,
            host: metric.host,
            le: metric.le,
            start,
            step,
            values,
        };
    });
}

const vector = v.object({
    status: v.literal("success"),
    data: v.object({
        result: v.array(
            v.object({
                metric: v.record(v.string(), v.string()),
                values: samples,
            }),
        ),
    }),
});

export type HttpBreakdown = { key: string; requests: number };

export type Total = { metric: Record<string, string>; value: number };

/** Reads a start=end range query as one value per series, leaving out the ones without a number. */
export function parseTotals(text: string): Total[] {
    return v.parse(vector, JSON.parse(text)).data.result.flatMap(({ metric, values }) => {
        const value = Number(values.at(-1)?.[1]);

        return Number.isFinite(value) ? [{ metric, value }] : [];
    });
}

function sumBy(totals: Total[], label: string) {
    const sums = new Map<string, number>();

    for (const { metric, value } of totals)
        sums.set(metric[label] ?? "", (sums.get(metric[label] ?? "") ?? 0) + value);

    return sums;
}

/** Requests per value of `label`. A series without the label (e.g. an IP with no known country) gets the empty key. */
export function breakdown(totals: Total[], label: string): HttpBreakdown[] {
    return [...sumBy(totals, label)].flatMap(([key, requests]) =>
        requests > 0 ? [{ key, requests }] : [],
    );
}

/** Prometheus' histogram_quantile over one set of cumulative `le` buckets; null without requests. */
export function histogramQuantile(quantile: number, buckets: [bound: number, count: number][]) {
    const sorted = buckets.toSorted(([a], [b]) => a - b);
    const [last, total = 0] = sorted.at(-1) ?? [];

    if (sorted.length < 2 || last !== Infinity || total <= 0) return null;
    const rank = quantile * total;
    let lower = 0;
    let below = 0;

    for (const [bound, cumulative] of sorted) {
        // Buckets are cumulative, but increase() extrapolation can dip one below the previous.
        const count = Math.max(cumulative, below);

        if (count >= rank)
            // Like Prometheus, a rank in the +Inf bucket answers with the highest finite bound.
            return bound === Infinity
                ? lower
                : lower + ((bound - lower) * (rank - below)) / (count - below);

        lower = bound;
        below = count;
    }

    return lower;
}

/**
 * Sums an HttpQuery's per-host series into one series per service, since a service can have
 * several hosts. With a quantile, the `le` buckets are summed and the quantile taken per sample.
 * Services without any series are left out, as PromQL would.
 */
function serviceValues(
    text: string,
    start: number,
    end: number,
    step: number,
    hosts: Map<string, string[]>,
    quantile?: number,
): [serviceId: string, values: (number | null)[]][] {
    const result = v.parse(vector, JSON.parse(text)).data.result;
    const length = Math.floor((end - start) / step) + 1;

    return routedHosts(hosts).flatMap(([serviceId, names]): [string, (number | null)[]][] => {
        // Keyed by `le` for a quantile; a plain sum has one key.
        const sums = new Map<string, (number | null)[]>();

        for (const { metric, values } of result) {
            if (!names.includes(metric.host ?? "")) continue;
            const key = quantile === undefined ? "" : (metric.le ?? "");
            const sum = sums.get(key) ?? Array<number | null>(length).fill(null);

            onGrid(values, start, end, step).forEach((value, index) => {
                if (value !== null) sum[index] = (sum[index] ?? 0) + value;
            });
            sums.set(key, sum);
        }

        if (!sums.size) return [];

        if (quantile === undefined) return [[serviceId, sums.get("") ?? []]];

        return [
            [
                serviceId,
                Array.from({ length }, (_, index) =>
                    histogramQuantile(
                        quantile,
                        [...sums].flatMap(([le, sum]): [number, number][] => {
                            const count = sum[index] ?? null;

                            return count === null
                                ? []
                                : [[le === "+Inf" ? Infinity : Number(le), count]];
                        }),
                    ),
                ),
            ],
        ];
    });
}

/** Chart series for a per-host HttpQuery, one per service. */
export function parseServiceSeries(
    text: string,
    start: number,
    end: number,
    step: number,
    hosts: Map<string, string[]>,
    quantile?: number,
): PackedMetricSeries[] {
    return serviceValues(text, start, end, step, hosts, quantile).map(([serviceId, values]) => ({
        machineId: "",
        serviceId,
        container: "",
        start,
        step,
        values: values.map(chartValue),
    }));
}

/** Who sent the requests over the range, from Alloy's access-log counters. */
export type HttpSummary = {
    status: "ok" | "no-routes" | "not-collecting";
    /** Null until Alloy has counted the first access log with a config that records visitors. */
    visitors: {
        countries: HttpBreakdown[];
        clients: HttpBreakdown[];
        protocols: HttpBreakdown[];
    } | null;
};
