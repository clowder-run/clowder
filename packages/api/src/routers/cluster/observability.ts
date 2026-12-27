import { createHash } from "node:crypto";
import { appSecret } from "@clowder/config/env";
import { ORPCError } from "@orpc/server";
import { currentWindow, swr } from "@clowder/cache";
import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import {
    clusterMonitoring,
    clusters,
    kubernetesClusters,
    projects,
    resourceGroups,
    resources,
} from "@clowder/db/schema/index";
import { kubernetesClient, type KubernetesClient } from "@clowder/kubernetes/client";
import { namespacesOf } from "../../environment-kind";
import { RESOURCE_LABEL } from "@clowder/kubernetes/manifests";
import { greptimeProxy } from "@clowder/kubernetes/monitoring";
import { resourcePods, type Pod } from "@clowder/kubernetes/pods";
import { unwrap, type UcClient } from "@clowder/uncloud";
import {
    monitoringRequest,
    sidecarTransport,
    sql as greptimeSql,
    type GreptimeTransport,
} from "@clowder/uncloud/greptime";
import {
    ALLOY_SERVICE,
    GREPTIME_SERVICE,
    MONITORING_DATABASE,
} from "@clowder/uncloud/monitoring-compose";
import { decryptMonitoringPassword } from "@clowder/uncloud/secrets";
import { scrapeIntervalOf } from "@clowder/uncloud/scrape-interval";
import { and, asc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import * as v from "valibot";
import {
    capabilityMissing,
    organizationBase,
    organizationProcedure,
    uncloudClient,
    uncloudOnly,
} from "../..";
import { scope, type Access } from "../../scopes";
import { canReadSecrets, hideHost, readsEveryValue } from "../../secrets";
import { serviceReader } from "../../service-values";
import { formatComposeFile, resourceComposePrefix } from "@clowder/uncloud/compose";
import { pinnedVolumeName } from "@clowder/uncloud/compose-volumes";
import {
    chartPoints,
    dnsMetricNames,
    dnsMetricQueries,
    httpMetricNames,
    hostGroups,
    httpQueries,
    visitorsQuery,
    httpTrafficMetricNames,
    caddyMetricTables,
    parseServiceSeries,
    parseTotals,
    breakdown,
    visitorRequests,
    type HttpSummary,
    metricNames,
    metricQueries,
    metricWindow,
    kubernetesLabels,
    resumeAt,
    withLatest,
    type MetricWindow,
    parseMetricSeries,
    mysqlMetricNames,
    mysqlMetricQueries,
    mysqlMetricTables,
    postgresMetricNames,
    postgresMetricQueries,
    postgresMetricTables,
    rangePresets,
    serviceHosts,
    uncloudLabels,
    type SeriesLabels,
    serviceIdPattern,
    type DnsMetricName,
    type HttpMetricName,
    type MetricName,
    type ChartPoints,
    type ObservabilityRange,
    type PackedMetricSeries,
    type MysqlMetricName,
    type PostgresMetricName,
    type VolumeMetricName,
    databaseImageName,
    volumeMetricNames,
    volumeMetricQueries,
    type ObservabilityContainer,
    type ObservabilityService,
} from "../../observability";

const containerInspect = v.fallback(
    v.object({
        Id: v.optional(v.string()),
        Name: v.optional(v.string()),
        Created: v.optional(v.string()),
        RestartCount: v.optional(v.number()),
        State: v.nullish(
            v.object({
                Running: v.optional(v.boolean()),
                Status: v.optional(v.string()),
                OOMKilled: v.optional(v.boolean()),
                StartedAt: v.optional(v.string()),
                Health: v.nullish(v.object({ Status: v.string() })),
            }),
        ),
        HostConfig: v.nullish(
            v.object({ Memory: v.optional(v.number()), NanoCpus: v.optional(v.number()) }),
        ),
        Config: v.nullish(
            v.object({
                Image: v.optional(v.string()),
                Labels: v.nullish(v.record(v.string(), v.string())),
            }),
        ),
    }),
    {},
);

const unreachable = () => new ORPCError("BAD_GATEWAY", { message: "Monitoring is unreachable." });

// Shown only as the latest value without a service scope, never charted, so a single sample is enough.
const latestOnly = new Set<MetricName | DnsMetricName>([
    "serviceCpu",
    "serviceMemory",
    "serviceNetworkIn",
    "serviceNetworkOut",
]);

const clusterInput = v.object({ clusterId: v.pipe(v.string(), v.uuid()) });

const positiveInteger = v.pipe(v.number(), v.integer(), v.gtValue(0));

const rangeInput = v.union([
    v.picklist(rangePresets),
    v.pipe(
        v.object({ from: positiveInteger, to: positiveInteger }),
        v.check(
            ({ from, to }) => to - from >= 60 && to - from <= 400 * 86400,
            "Custom ranges must span between 1 minute and 400 days.",
        ),
    ),
]);

const serviceIdsInput = v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.regex(serviceIdPattern))), v.maxLength(100)),
);

/** `interval` is the cluster's scrape interval in seconds, which every time grid and rate() window follows. */
type MonitoringCluster = { id: string; password: string; interval: number };

/** How procedures reach a monitored cluster: its monitoring database, and its sidecar or API server. */
type MonitoringTarget = {
    greptime: GreptimeTransport;
    uc: UcClient | null;
    kubernetes: KubernetesClient | null;
};

function ucServices(cluster: MonitoringCluster, uc: UcClient) {
    return swr(`uc-services:${cluster.id}`, currentWindow(), () =>
        unwrap(uc.GET("/api/v1/services", { signal: AbortSignal.timeout(30_000) })).catch(() => {
            throw unreachable();
        }),
    );
}

function monitoringPassword(cluster: MonitoringCluster) {
    return decryptMonitoringPassword(cluster.password, appSecret(), cluster.id);
}

function queryText(
    cluster: MonitoringCluster,
    greptime: GreptimeTransport,
    query: string,
    start: number,
    end: number,
    step: number,
) {
    return monitoringRequest(
        greptime,
        monitoringPassword(cluster),
        `/v1/prometheus/api/v1/query_range?db=${MONITORING_DATABASE}`,
        new URLSearchParams({
            query,
            start: String(start),
            end: String(end),
            step: String(step),
        }),
        AbortSignal.timeout(30_000),
    );
}

async function queryRange(
    cluster: MonitoringCluster,
    greptime: GreptimeTransport,
    query: string,
    start: number,
    end: number,
    step: number,
    labels = uncloudLabels,
): Promise<PackedMetricSeries[]> {
    return parseMetricSeries(
        await queryText(cluster, greptime, query, start, end, step),
        start,
        end,
        step,
        labels,
    );
}

/**
 * A fetch on the step grid from `from`, plus each series' sample at the newest scrape when the
 * grid trails it, so a long range still ends at the latest value.
 */
async function gridWithLatest(
    window: MetricWindow,
    from: number,
    run: (start: number, end: number) => Promise<PackedMetricSeries[]>,
) {
    const [grid, head] = await Promise.all([
        run(from, window.end),
        window.latest > window.end ? run(window.latest, window.latest) : [],
    ]);

    return withLatest(grid, head);
}

/**
 * Alloy creates a metric's table with its first sample, and PromQL on a missing table fails.
 * HTTP tables appear after the first proxied request, Postgres tables after an exporter's first
 * scrape (both only once monitoring runs a config that collects them).
 */
function collecting(
    cluster: MonitoringCluster,
    greptime: GreptimeTransport,
    kind: string,
    tables: readonly string[],
) {
    return swr(`${kind}-tables:${cluster.id}`, Math.floor(Date.now() / 300_000), async () => {
        // Table names are constants from this codebase, never user input.
        const rows = await greptimeSql(
            greptime,
            monitoringPassword(cluster),
            `SELECT table_name FROM information_schema.tables WHERE table_schema = '${MONITORING_DATABASE}' AND table_name IN (${tables.map((table) => `'${table}'`).join(", ")})`,
            AbortSignal.timeout(30_000),
        );

        return rows.length === tables.length;
    });
}

function toContainer(
    machineId: string,
    machineName: string,
    container: v.InferOutput<typeof containerInspect>,
): ObservabilityContainer {
    const memory = container.HostConfig?.Memory;
    const cpus = container.HostConfig?.NanoCpus;
    const started = container.State?.StartedAt;

    return {
        id: container.Id ?? "",
        name: container.Name?.replace(/^\//u, "") ?? "",
        image: container.Config?.Image ?? "",
        machineId,
        machineName,
        running: container.State?.Running ?? false,
        state: container.State?.Status ?? "unknown",
        health: container.State?.Health?.Status ?? null,
        restarts: container.RestartCount ?? 0,
        oomKilled: container.State?.OOMKilled ?? false,
        createdAt: container.Created,
        // Docker reports never-started containers as year 0001.
        startedAt: started && !started.startsWith("0001") ? started : null,
        memoryLimit: memory ? memory : null,
        cpuLimit: cpus ? cpus / 1e9 : null,
    };
}

type MetricResponse = {
    start: number;
    /** The newest scrape the series reach, which trails past the step grid's end by up to a step. */
    end: number;
    step: number;
    series: PackedMetricSeries[];
    /**
     * HTTP metrics: whether the services have ingress hostnames and Alloy is recording traffic.
     * Database metrics: whether any exporter of that engine has been scraped yet.
     */
    status: "ok" | "no-routes" | "not-collecting";
};

type ObservabilityMetricName =
    | MetricName
    | HttpMetricName
    | DnsMetricName
    | PostgresMetricName
    | MysqlMetricName
    | VolumeMetricName;

function isHttpMetric(name: ObservabilityMetricName): name is HttpMetricName {
    return [...httpMetricNames, ...httpTrafficMetricNames].some((item) => item === name);
}

function isVolumeMetric(name: ObservabilityMetricName): name is VolumeMetricName {
    return volumeMetricNames.some((item) => item === name);
}

/** The Docker name a volume is pinned to (moved services keep theirs), from the running spec first. */
function pinnedName(resource: { spec: string | null; draftSpec: string | null }, volume: string) {
    try {
        const compose = resource.spec?.trim() ? resource.spec : resource.draftSpec;

        return compose ? pinnedVolumeName(compose, volume) : undefined;
    } catch {
        return undefined;
    }
}

async function volumeMetric(
    cluster: MonitoringCluster,
    greptime: GreptimeTransport,
    name: VolumeMetricName,
    range: ObservabilityRange,
    points: ChartPoints,
    prefix: string | undefined,
    volume: string,
    services: string[],
    pinned: string | undefined,
): Promise<MetricResponse> {
    const window = metricWindow(range, cluster.interval, points);
    const { start, step, latest: end } = window;

    return swr(
        `volume:${cluster.id}:${name}:${JSON.stringify(range)}:${points}:${prefix}:${volume}:${pinned}:${services.toSorted().join(",")}`,
        window.latest,
        async () => {
            try {
                // The size table appears once a sidecar that reports volume sizes has been scraped.
                if (
                    name === "volumeSize" &&
                    !(await collecting(cluster, greptime, "volume", ["clowder_volume_size_bytes"]))
                )
                    return { start, end, step, series: [], status: "not-collecting" as const };

                const query = volumeMetricQueries(
                    cluster.id,
                    step,
                    cluster.interval,
                    prefix,
                    volume,
                    services,
                    pinned,
                )[name];

                return {
                    start,
                    end,
                    step,
                    series: await gridWithLatest(window, start, (first, last) =>
                        queryRange(cluster, greptime, query, first, last, step),
                    ),
                    status: "ok" as const,
                };
            } catch {
                throw unreachable();
            }
        },
    );
}

function isPostgresMetric(name: ObservabilityMetricName): name is PostgresMetricName {
    return postgresMetricNames.some((item) => item === name);
}

function isMysqlMetric(name: ObservabilityMetricName): name is MysqlMetricName {
    return mysqlMetricNames.some((item) => item === name);
}

async function databaseMetric(
    cluster: MonitoringCluster,
    greptime: GreptimeTransport,
    name: PostgresMetricName | MysqlMetricName,
    range: ObservabilityRange,
    points: ChartPoints,
    serviceIds: string[],
): Promise<MetricResponse> {
    const window = metricWindow(range, cluster.interval, points);
    const { start, step, latest: end } = window;
    const engine = isPostgresMetric(name) ? "postgres" : "mysql";

    return swr(
        `${engine}:${cluster.id}:${name}:${JSON.stringify(range)}:${points}:${serviceIds.toSorted().join(",")}`,
        window.latest,
        async () => {
            try {
                const tables = engine === "postgres" ? postgresMetricTables : mysqlMetricTables;

                if (!(await collecting(cluster, greptime, engine, tables)))
                    return { start, end, step, series: [], status: "not-collecting" as const };

                const query = isPostgresMetric(name)
                    ? postgresMetricQueries(cluster.id, step, cluster.interval, serviceIds)[name]
                    : mysqlMetricQueries(cluster.id, step, cluster.interval, serviceIds)[name];

                return {
                    start,
                    end,
                    step,
                    series: await gridWithLatest(window, start, (first, last) =>
                        queryRange(cluster, greptime, query, first, last, step),
                    ),
                    status: "ok" as const,
                };
            } catch {
                throw unreachable();
            }
        },
    );
}

/**
 * Each service's ingress hostnames. No service filter means the whole cluster. Kubernetes has no
 * Caddy, so its services have none.
 */
async function serviceHostMap(
    cluster: MonitoringCluster,
    uc: UcClient | null,
    serviceIds: string[],
) {
    const hosts = new Map<string, string[]>();

    if (!uc) return hosts;
    const services = await ucServices(cluster, uc);

    for (const service of services.items)
        if (!serviceIds.length || serviceIds.includes(service.id))
            hosts.set(service.id, [
                ...new Set(
                    service.containers.flatMap((item) =>
                        serviceHosts(
                            v.parse(containerInspect, item.container).Config?.Labels?.[
                                "uncloud.service.ports"
                            ],
                        ),
                    ),
                ),
            ]);

    return hosts;
}

/**
 * The selected services' hostnames, and whether Caddy's tables exist yet (null when GreptimeDB
 * could not be asked). Both are cached; on a miss they are two sidecar round-trips, run together.
 */
function recordedHosts(cluster: MonitoringCluster, target: MonitoringTarget, serviceIds: string[]) {
    return Promise.all([
        serviceHostMap(cluster, target.uc, serviceIds),
        collecting(cluster, target.greptime, "http", caddyMetricTables).catch(() => null),
    ]);
}

async function httpMetric(
    cluster: MonitoringCluster,
    target: MonitoringTarget,
    name: HttpMetricName,
    range: ObservabilityRange,
    points: ChartPoints,
    serviceIds: string[],
    after: number | undefined,
): Promise<MetricResponse> {
    const window = metricWindow(range, cluster.interval, points);
    const { step } = window;
    const from = resumeAt(window, after);
    const shown = { start: window.start, end: window.latest, step };
    const [hosts, recorded] = await recordedHosts(cluster, target, serviceIds);
    const queries = httpQueries(cluster.id, step, cluster.interval, hosts);

    if (!queries) return { ...shown, series: [], status: "no-routes" };

    if (recorded === null) throw unreachable();

    if (!recorded) return { ...shown, series: [], status: "not-collecting" };

    return swr(
        `http:${cluster.id}:${name}:${JSON.stringify(range)}:${points}:${after === undefined ? "full" : from}:${JSON.stringify([...hosts].sort())}`,
        window.latest,
        async () => {
            try {
                const groups = queries[name].batched ? hostGroups(hosts) : [hosts];

                const series = await Promise.all(
                    groups.map(async (group) => {
                        const query = httpQueries(cluster.id, step, cluster.interval, group)?.[
                            name
                        ];

                        if (!query) return [];

                        return gridWithLatest(window, from, async (first, last) => {
                            const text = await queryText(
                                cluster,
                                target.greptime,
                                query.query,
                                first,
                                last,
                                step,
                            );

                            return query.perHost
                                ? parseServiceSeries(text, first, last, step, group, query.quantile)
                                : parseMetricSeries(text, first, last, step);
                        });
                    }),
                );

                return { ...shown, series: series.flat(), status: "ok" as const };
            } catch {
                throw unreachable();
            }
        },
    );
}

/** Who sent the requests over the range. Every other HTTP figure is worked out in the browser. */
async function httpSummary(
    cluster: MonitoringCluster,
    target: MonitoringTarget,
    range: ObservabilityRange,
    serviceIds: string[],
): Promise<HttpSummary> {
    // Totals are read at the newest scrape, not the step grid, so they include the latest requests.
    const { latest, duration } = metricWindow(range, cluster.interval);
    const [hosts, recorded] = await recordedHosts(cluster, target, serviceIds);
    const query = visitorsQuery(cluster.id, duration, hosts);

    if (!query) return { status: "no-routes", visitors: null };

    if (recorded === null) throw unreachable();

    if (!recorded) return { status: "not-collecting", visitors: null };

    return swr(
        `http-visitors:${cluster.id}:${JSON.stringify(range)}:${JSON.stringify([...hosts].sort())}`,
        latest,
        async () => {
            try {
                if (!(await collecting(cluster, target.greptime, "visitors", [visitorRequests])))
                    return { status: "ok" as const, visitors: null };

                const series = parseTotals(
                    await queryText(cluster, target.greptime, query, latest, latest, 15),
                );

                return {
                    status: "ok" as const,
                    visitors: {
                        countries: breakdown(series, "country"),
                        clients: breakdown(series, "client"),
                        protocols: breakdown(series, "proto"),
                    },
                };
            } catch {
                throw unreachable();
            }
        },
    );
}

const monitoringMiddleware = organizationBase.middleware(
    async ({ context: { db, organizationId }, next }, input: { clusterId: string }) => {
        const [cluster] = await db
            .select({
                id: clusters.id,
                kind: clusters.kind,
                sidecarUrl: clusters.sidecarUrl,
                sidecarToken: clusters.sidecarToken,
                sidecarCertificate: clusters.sidecarCertificate,
                initializedAt: clusters.initializedAt,
                configuration: clusters.initializationConfiguration,
                password: clusterMonitoring.encryptedPassword,
                monitoringResource: clusterMonitoring.resourceId,
                monitoringProject: clusterMonitoring.projectId,
                capabilities: kubernetesClusters.capabilities,
                kubernetesPassword: kubernetesClusters.monitoringPassword,
            })
            .from(clusters)
            .leftJoin(clusterMonitoring, eq(clusterMonitoring.clusterId, clusters.id))
            .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
            .where(
                and(eq(clusters.id, input.clusterId), eq(clusters.organizationId, organizationId)),
            )
            .limit(1);

        if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

        // Its components YAML scrapes at the default interval.
        const interval = scrapeIntervalOf(cluster.configuration);

        if (cluster.kind === "kubernetes") {
            capabilityMissing(cluster.capabilities, "observability");

            const credentials = await kubernetesCredentials(db, cluster.id);

            if (!credentials || !cluster.kubernetesPassword)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "Install monitoring from the cluster's page to collect metrics.",
                });

            const kubernetes = kubernetesClient(credentials);

            const target: MonitoringTarget = {
                greptime: greptimeProxy(kubernetes),
                uc: null,
                kubernetes,
            };

            return next({
                context: {
                    cluster: { ...cluster, password: cluster.kubernetesPassword, interval },
                    target,
                },
            });
        }

        if (!cluster.initializedAt || !cluster.password)
            throw new ORPCError("PRECONDITION_FAILED", {
                message: "Initialize monitoring to collect metrics.",
            });

        const uc = uncloudClient(cluster);
        const target: MonitoringTarget = { greptime: sidecarTransport(uc), uc, kubernetes: null };

        return next({
            context: { cluster: { ...cluster, password: cluster.password, interval }, target },
        });
    },
);

/** Uncloud's sidecar for procedures only Uncloud clusters have the data for. */
function sidecarOf(target: MonitoringTarget) {
    if (!target.uc) throw uncloudOnly();

    return target.uc;
}

/**
 * How a Kubernetes cluster's series are labelled when they're scoped to `serviceIds`, its
 * resources: by the namespaces of their projects. No IDs means every project on the cluster.
 */
async function seriesLabels(
    db: Database,
    cluster: MonitoringCluster,
    target: MonitoringTarget,
    serviceIds: string[],
): Promise<SeriesLabels> {
    if (!target.kubernetes) return uncloudLabels;

    const rows = await db
        .selectDistinct({ environmentId: resources.environmentId })
        .from(projects)
        .innerJoin(resources, eq(resources.projectId, projects.id))
        .where(
            and(
                eq(projects.clusterId, cluster.id),
                serviceIds.length ? inArray(resources.id, serviceIds) : undefined,
            ),
        );

    const namespaces = await namespacesOf(
        db,
        rows.map((row) => row.environmentId),
    );

    return kubernetesLabels([...namespaces.values()]);
}

/** A pod as a container of its resource's service. */
function podContainer(pod: Pod): ObservabilityContainer {
    const statuses = pod.status.containerStatuses;
    const node = pod.spec.nodeName ?? "";
    const running = pod.status.phase === "Running";

    return {
        id: pod.metadata.name,
        name: pod.metadata.name,
        image: pod.spec.containers[0]?.image ?? "",
        machineId: node,
        machineName: node,
        running,
        state: pod.status.phase?.toLowerCase() ?? "unknown",
        health: running && statuses.every((status) => status.ready) ? "healthy" : null,
        restarts: statuses.reduce((sum, status) => sum + (status.restartCount ?? 0), 0),
        oomKilled: statuses.some((status) => status.lastState?.terminated?.reason === "OOMKilled"),
        startedAt: pod.status.startTime ?? null,
        // shortcut: limits aren't read, so usage is measured against the node; parse them when it matters.
        memoryLimit: null,
        cpuLimit: null,
    };
}

/**
 * Uploaded icons are data URLs; serve them from the versioned icon route instead of repeating
 * them in every response. Groups win over their resources' own icons.
 */
function iconUrl(
    id: string,
    icon: string | null,
    groupId: string | null = null,
    groupIcon: string | null = null,
) {
    const [owner, value] = groupIcon ? [groupId ?? id, groupIcon] : [id, icon];

    if (!value) return null;

    if (!value.startsWith("data:")) return value;

    const version = createHash("md5").update(value).digest("hex").slice(0, 12);

    return `/resource-icons/${owner}?v=${version}`;
}

/** On Kubernetes, each manifests resource is a service and its pods are its containers. */
async function kubernetesServices(
    db: Database,
    cluster: MonitoringCluster,
    kubernetes: KubernetesClient,
): Promise<ObservabilityService[]> {
    const rows = await db
        .select({
            id: resources.id,
            name: resources.name,
            projectId: resources.projectId,
            environmentId: resources.environmentId,
            icon: resources.icon,
            groupId: resources.groupId,
            groupIcon: resourceGroups.icon,
        })
        .from(resources)
        .innerJoin(projects, eq(projects.id, resources.projectId))
        .leftJoin(resourceGroups, eq(resourceGroups.id, resources.groupId))
        .where(and(eq(projects.clusterId, cluster.id), eq(resources.type, "manifests")))
        .orderBy(asc(resources.name));

    const namespaces = await namespacesOf(
        db,
        rows.map((row) => row.environmentId),
    );

    const pods = (
        await Promise.all(
            [...namespaces].map(([environmentId, namespace]) =>
                resourcePods(
                    kubernetes,
                    namespace,
                    rows.flatMap((row) => (row.environmentId === environmentId ? [row.id] : [])),
                    AbortSignal.timeout(30_000),
                ),
            ),
        )
    ).flat();

    return rows.map((row) => ({
        id: row.id,
        name: row.name,
        resource: { projectId: row.projectId, resourceId: row.id, name: row.name },
        icon: iconUrl(row.id, row.icon, row.groupId, row.groupIcon),
        containers: pods
            .filter((pod) => pod.metadata.labels?.[RESOURCE_LABEL] === row.id)
            .map(podContainer)
            .sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

function hideMetricHosts(metric: MetricResponse): MetricResponse {
    return {
        ...metric,
        series: metric.series.map((series) =>
            series.host ? { ...series, host: hideHost(series.host) } : series,
        ),
    };
}

/**
 * Leaves out images Variables may have been filled into, for someone those are hidden from. Which
 * database one runs stays, since that decides the metrics there are.
 */
async function hideServiceImages(
    db: Database,
    access: Access,
    clusterId: string,
    services: ObservabilityService[],
    kubernetes: boolean,
) {
    // A resource's pods carry its label, but an Uncloud service only shares a name with one.
    const reads = kubernetes
        ? await resourceReader(db, access, services)
        : await serviceReader(
              db,
              access,
              clusterId,
              services.map(({ name }) => name),
          );

    return services.map((service) => ({
        ...service,
        containers: service.containers.map((container) =>
            reads(kubernetes ? service.id : service.name, container.createdAt)
                ? container
                : { ...container, image: databaseImageName(container.image) },
        ),
    }));
}

/** Tells whether `access` reads the values of a resource, by its id. */
async function resourceReader(db: Database, access: Access, list: { id: string }[]) {
    const rows = list.length
        ? await db
              .select({
                  id: resources.id,
                  projectId: resources.projectId,
                  environmentId: resources.environmentId,
              })
              .from(resources)
              .where(
                  inArray(
                      resources.id,
                      list.map(({ id }) => id),
                  ),
              )
        : [];

    const readable = new Set(rows.flatMap((row) => (canReadSecrets(access, row) ? [row.id] : [])));

    return (id: string) => readable.has(id);
}

export const observabilityRouter = {
    listObservableClusters: organizationProcedure
        .meta(scope("clusters", "read"))
        .handler(async ({ context: { db, organizationId } }) => {
            const rows = await db
                .select({
                    id: clusters.id,
                    name: clusters.name,
                    monitored: sql<boolean>`${clusters.initializedAt} is not null`,
                    configuration: clusters.initializationConfiguration,
                })
                .from(clusters)
                // A cluster still being set up can't be monitored yet, and Kubernetes clusters have no monitoring.
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        isNull(clusters.provisioning),
                        eq(clusters.kind, "uncloud"),
                    ),
                )
                .orderBy(asc(clusters.name));

            // Pages refresh as often as their clusters are scraped.
            return rows.map(({ configuration, ...row }) => ({
                ...row,
                scrapeIntervalSeconds: scrapeIntervalOf(configuration),
            }));
        }),
    getObservabilityMachines: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(clusterInput)
        .use(monitoringMiddleware)
        .handler(({ context: { cluster, target } }) =>
            swr(`machines:${cluster.id}`, currentWindow(), async () => {
                const machines = await unwrap(
                    sidecarOf(target).GET("/api/v1/machines", {
                        signal: AbortSignal.timeout(30_000),
                    }),
                ).catch(() => {
                    throw unreachable();
                });

                return machines.items.map(({ id, name, state }) => ({ id, name, state }));
            }),
        ),
    getObservabilityServices: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(clusterInput)
        .use(monitoringMiddleware)
        .handler(async ({ context: { access, db, cluster, target } }) => {
            const services = await swr(
                `services:${cluster.id}`,
                currentWindow(),
                async (): Promise<ObservabilityService[]> => {
                    if (target.kubernetes)
                        return kubernetesServices(db, cluster, target.kubernetes).catch(() => {
                            throw unreachable();
                        });

                    const [services, resourceList] = await Promise.all([
                        ucServices(cluster, sidecarOf(target)),
                        db
                            .select({
                                ...getTableColumns(resources),
                                groupIcon: resourceGroups.icon,
                            })
                            .from(resources)
                            .innerJoin(projects, eq(projects.id, resources.projectId))
                            .leftJoin(resourceGroups, eq(resourceGroups.id, resources.groupId))
                            .where(and(eq(projects.clusterId, cluster.id))),
                    ]);

                    type ServiceLink = {
                        projectId: string;
                        resourceId: string;
                        name: string;
                        icon: string | null;
                    };

                    const links = new Map<string, ServiceLink | null>();

                    for (const resource of resourceList) {
                        if (!resource.spec) continue;

                        try {
                            for (const name of formatComposeFile(
                                resource.spec,
                                resourceComposePrefix(resource),
                            ).serviceNames)
                                links.set(
                                    name,
                                    links.has(name)
                                        ? null
                                        : {
                                              projectId: resource.projectId,
                                              resourceId: resource.id,
                                              name: resource.name,
                                              icon: iconUrl(
                                                  resource.id,
                                                  resource.icon,
                                                  resource.groupId,
                                                  resource.groupIcon,
                                              ),
                                          },
                                );
                        } catch {
                            /* An invalid imported Compose file cannot identify its services. */
                        }
                    }

                    if (cluster.monitoringResource && cluster.monitoringProject) {
                        const monitoring = resourceList.find(
                            (resource) => resource.id === cluster.monitoringResource,
                        );

                        for (const name of [GREPTIME_SERVICE, ALLOY_SERVICE])
                            links.set(name, {
                                projectId: cluster.monitoringProject,
                                resourceId: cluster.monitoringResource,
                                name: monitoring?.name ?? "Monitoring",
                                icon: monitoring
                                    ? iconUrl(
                                          monitoring.id,
                                          monitoring.icon,
                                          monitoring.groupId,
                                          monitoring.groupIcon,
                                      )
                                    : null,
                            });
                    }

                    return services.items
                        .map((service) => {
                            const link = links.get(service.name) ?? null;

                            return {
                                id: service.id,
                                name: service.name,
                                resource: link && {
                                    projectId: link.projectId,
                                    resourceId: link.resourceId,
                                    name: link.name,
                                },
                                icon: link?.icon ?? null,
                                containers: service.containers
                                    .map((item) =>
                                        toContainer(
                                            item.machineId,
                                            item.machineName,
                                            v.parse(containerInspect, item.container),
                                        ),
                                    )
                                    .sort(
                                        (a, b) =>
                                            a.machineName.localeCompare(b.machineName) ||
                                            a.name.localeCompare(b.name),
                                    ),
                            };
                        })
                        .sort((a, b) => a.name.localeCompare(b.name));
                },
            );

            // Shared by everyone who asks, so what this caller may see is decided after it.
            return hideServiceImages(db, access, cluster.id, services, target.kubernetes !== null);
        }),
    getHttpSummary: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(
            v.object({
                ...clusterInput.entries,
                range: rangeInput,
                serviceIds: serviceIdsInput,
            }),
        )
        .use(monitoringMiddleware)
        .handler(({ context: { cluster, target }, input: { range, serviceIds } }) =>
            httpSummary(cluster, target, range, serviceIds ?? []),
        ),
    // Each service's ingress hostnames, so the browser can sum the raw host series per service.
    getHttpRoutes: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(clusterInput)
        .use(monitoringMiddleware)
        .handler(async ({ context: { access, cluster, target } }) => {
            const shown = (host: string) => (readsEveryValue(access) ? host : hideHost(host));

            try {
                const hosts = await serviceHostMap(cluster, target.uc, []);

                return [...hosts].flatMap(([serviceId, names]) =>
                    names.length ? [{ serviceId, hosts: names.map(shown) }] : [],
                );
            } catch {
                throw unreachable();
            }
        }),
    // HTTP, DNS, and database metrics share this procedure to stay within tsc's router type serialization limit.
    getObservabilityMetric: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(
            v.object({
                ...clusterInput.entries,
                name: v.picklist([
                    ...metricNames,
                    ...httpMetricNames,
                    ...httpTrafficMetricNames,
                    ...dnsMetricNames,
                    ...postgresMetricNames,
                    ...mysqlMetricNames,
                    ...volumeMetricNames,
                ]),
                // Scopes service metrics to these services and returns full charts instead of cluster-table shapes.
                serviceIds: serviceIdsInput,
                // Volume metrics: the resource and volume (Compose names) and the services mounting it.
                volume: v.optional(
                    v.object({
                        resourceId: v.pipe(v.string(), v.uuid()),
                        name: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
                        services: v.pipe(
                            v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
                            v.maxLength(100),
                        ),
                    }),
                ),
                range: rangeInput,
                // Sparklines ask for fewer points than full-size charts.
                points: v.optional(v.picklist(chartPoints), 120),
                // Seconds of the newest sample the browser holds; only what follows it is fetched.
                after: v.optional(v.pipe(v.number(), v.finite())),
            }),
        )
        .use(monitoringMiddleware)
        .handler(
            async ({
                context: { access, db, cluster, target },
                input: { name, range, points, serviceIds, volume, after },
            }): Promise<MetricResponse> => {
                if (isHttpMetric(name)) {
                    const metric = await httpMetric(
                        cluster,
                        target,
                        name,
                        range,
                        points,
                        serviceIds ?? [],
                        after,
                    );

                    return readsEveryValue(access) ? metric : hideMetricHosts(metric);
                }

                if (isVolumeMetric(name)) {
                    if (!volume)
                        throw new ORPCError("BAD_REQUEST", {
                            message: "Volume metrics need the volume and its resource.",
                        });

                    const [resource] = await db
                        .select({
                            slug: resources.slug,
                            settings: resources.settings,
                            spec: resources.spec,
                            draftSpec: resources.draftSpec,
                        })
                        .from(resources)
                        .innerJoin(projects, eq(projects.id, resources.projectId))
                        .where(
                            and(
                                eq(resources.id, volume.resourceId),
                                eq(projects.clusterId, cluster.id),
                            ),
                        );

                    if (!resource)
                        throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                    // Volume sizes come from the sidecar.
                    if (!target.uc) throw uncloudOnly();

                    return volumeMetric(
                        cluster,
                        target.greptime,
                        name,
                        range,
                        points,
                        resourceComposePrefix(resource),
                        volume.name,
                        volume.services,
                        pinnedName(resource, volume.name),
                    );
                }

                // Exporter series are only meaningful per resource, so they require a service scope.
                if (isPostgresMetric(name) || isMysqlMetric(name)) {
                    if (!serviceIds?.length)
                        throw new ORPCError("BAD_REQUEST", {
                            message: "Database metrics need the services to scope them to.",
                        });

                    return databaseMetric(
                        cluster,
                        target.greptime,
                        name,
                        range,
                        points,
                        serviceIds,
                    );
                }

                const window = metricWindow(range, cluster.interval, points);
                const { step, latest: end } = window;

                const latestOnlyQuery = latestOnly.has(name) && !serviceIds?.length;
                const start = latestOnlyQuery ? window.end : window.start;
                const from = Math.max(start, resumeAt(window, after));

                // Full windows stay cached across scrape windows so the last answer can be served
                // while it refreshes. Latest-only samples are cached per scrape so their end stays
                // aligned with the shared cluster end instead of trailing it.
                const part = latestOnlyQuery
                    ? `latest:${window.latest}`
                    : after === undefined
                      ? "full"
                      : from;

                return swr(
                    `metric:${cluster.id}:${name}:${JSON.stringify(range)}:${points}:${part}:${serviceIds?.toSorted().join(",") ?? ""}`,
                    window.latest,
                    async () => {
                        try {
                            const labels = await seriesLabels(
                                db,
                                cluster,
                                target,
                                serviceIds ?? [],
                            );

                            const query = {
                                ...metricQueries(
                                    cluster.id,
                                    step,
                                    cluster.interval,
                                    serviceIds,
                                    labels,
                                ),
                                ...dnsMetricQueries(cluster.id, step, cluster.interval),
                            }[name];

                            const series = latestOnlyQuery
                                ? await queryRange(
                                      cluster,
                                      target.greptime,
                                      query,
                                      end,
                                      end,
                                      step,
                                      labels,
                                  )
                                : await gridWithLatest(window, from, (first, last) =>
                                      queryRange(
                                          cluster,
                                          target.greptime,
                                          query,
                                          first,
                                          last,
                                          step,
                                          labels,
                                      ),
                                  );

                            return { start, end, step, series, status: "ok" as const };
                        } catch {
                            throw unreachable();
                        }
                    },
                );
            },
        ),
};
