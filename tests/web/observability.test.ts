import { ORPCError } from "@orpc/client";
import {
    hasMysqlExporter,
    hasPostgresExporter,
    isMysqlExporter,
    isPostgresExporter,
    histogramQuantile,
    hostGroups,
    httpQueries,
    metricNames,
    parseMetricSeries,
    parseServiceSeries,
    serviceHosts,
    unpackSeries,
    type ObservabilityContainer,
} from "../../packages/api/src/observability";
import { expect, it } from "vite-plus/test";
import {
    assembleCluster,
    bridgeGaps,
    bytes,
    cores,
    chartSeries,
    chartSeriesRatio,
    current,
    filesystemRows,
    machineList,
    machinesUsage,
    splitUnit,
    zoomWindow,
    cpuModeSeries,
    ratioPoints,
    rangeChange,
    spanText,
    averagePoints,
    valueAt,
    stackPoints,
    barSpans,
    usageLevel,
    usedOfTotal,
    percent,
    containerHealth,
    containerLabel,
    containerRows,
    serviceHealth,
    serviceRows,
    serviceSeries,
    rankMemory,
    rankTraffic,
    maxPoints,
    partPoints,
    successPoints,
    type ClusterData,
} from "../../apps/web/src/lib/observability";

const container = (overrides: Partial<ObservabilityContainer>): ObservabilityContainer => ({
    id: "c1",
    name: "web-1",
    image: "nginx:1.29",
    machineId: "node",
    machineName: "Node",
    running: true,
    state: "running",
    health: null,
    restarts: 0,
    oomKilled: false,
    startedAt: null,
    memoryLimit: null,
    cpuLimit: null,
    ...overrides,
});

const healthCluster = (containers: ObservabilityContainer[]): ClusterData => ({
    id: "a",
    name: "A",
    available: true,
    start: 0,
    end: 60,
    step: 15,
    unavailable: [],
    machines: [],
    services: [{ id: "web", name: "Web", resource: null, icon: null, containers }],
    metrics: {},
});

const healthAt = (containers: ObservabilityContainer[], now: number) =>
    serviceHealth(serviceRows([healthCluster(containers)])[0]!, now);

it("flags only live problems in a service's health", () => {
    const now = Date.parse("2026-11-06T12:00:00Z");
    const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

    expect(healthAt([container({})], now)).toEqual({ level: "ok", reason: "1/1 running" });
    expect(healthAt([], now)).toEqual({ level: "warning", reason: "No containers" });

    // Restarts never reset, so an old one must not flag the service forever.
    expect(healthAt([container({ restarts: 3, startedAt: minutesAgo(90) })], now).level).toBe("ok");

    expect(healthAt([container({ restarts: 4290, startedAt: minutesAgo(2) })], now)).toEqual({
        level: "warning",
        reason: "Restarted recently · 4290 restarts",
    });

    expect(
        healthAt([container({ running: false, state: "restarting", restarts: 1 })], now),
    ).toEqual({ level: "warning", reason: "0/1 running · Restarted recently · 1 restart" });

    expect(
        healthAt([container({}), container({ id: "c2", running: false, state: "exited" })], now),
    ).toEqual({ level: "warning", reason: "1/2 running" });

    expect(healthAt([container({ health: "unhealthy" })], now)).toEqual({
        level: "error",
        reason: "1 unhealthy",
    });

    const [row] = serviceRows([healthCluster([container({ restarts: 3, oomKilled: true })])]);

    expect(containerHealth(row!.containers[0]!, now)).toEqual({
        level: "error",
        reason: "running · OOM killed · 3 restarts",
    });
});

it("measures unlimited services against each machine's capacity once", () => {
    const sample = (name: string, machineId: string, value: number, serviceId = "") => ({
        name,
        machineId,
        serviceId,
        container: "",
        points: [{ time: 60000, value }],
    });

    const cluster: ClusterData = {
        ...healthCluster([
            container({}),
            container({ id: "c2", name: "web-2" }),
            container({ id: "c3", name: "web-3", machineId: "other" }),
        ]),
        metrics: {
            cores: [sample("cores", "node", 4), sample("cores", "other", 4)],
            memoryTotal: [
                sample("memoryTotal", "node", 1000),
                sample("memoryTotal", "other", 1000),
            ],
            serviceCpu: [sample("serviceCpu", "node", 200, "web")],
            serviceMemory: [sample("serviceMemory", "node", 500, "web")],
        },
    };

    expect(serviceRows([cluster])[0]).toMatchObject({ cpuPercent: 25, memoryPercent: 25 });

    // Without every machine's capacity the share would be overstated, so there is none.
    const { memoryTotal: _, ...partial } = cluster.metrics;

    expect(serviceRows([{ ...cluster, metrics: partial }])[0]).toMatchObject({
        cpuPercent: 25,
        memoryPercent: null,
    });
});

it("detects Postgres metrics from a Postgres server and postgres-exporter in any services", () => {
    const services = (...images: string[]) =>
        images.map((image, index) => ({
            id: `s${index}`,
            name: `service-${index}`,
            resource: null,
            icon: null,
            containers: [container({ image })],
        }));

    expect(
        hasPostgresExporter(
            services("postgres:18-alpine", "prometheuscommunity/postgres-exporter:v0.20.1"),
        ),
    ).toBe(true);
    expect(
        hasPostgresExporter(
            services(
                "docker.io/library/postgres@sha256:abc",
                "quay.io/prometheuscommunity/postgres-exporter",
            ),
        ),
    ).toBe(true);
    expect(hasPostgresExporter(services("postgres:18", "wrouesnel/postgres_exporter"))).toBe(true);
    expect(
        hasPostgresExporter(services("timescale/timescaledb:2.31.0-pg18", "postgres-exporter")),
    ).toBe(true);
    expect(hasPostgresExporter(services("postgres:18-alpine"))).toBe(false);
    expect(hasPostgresExporter(services("mysql:9", "postgres-exporter"))).toBe(false);
    expect(
        services("postgres:18", "prometheuscommunity/postgres-exporter:v0.20.1").map(
            isPostgresExporter,
        ),
    ).toEqual([false, true]);
});

it("matches filesystem usage by machine, device, mount and type, preserving missing samples", () => {
    const samples = (values: [string, string, string, string][]) =>
        parseMetricSeries(
            JSON.stringify({
                status: "success",
                data: {
                    resultType: "matrix",
                    result: values.map(([machine_id, device, mountpoint, value]) => ({
                        metric: { machine_id, device, mountpoint, fstype: "ext4" },
                        values: [[60, value]],
                    })),
                },
            }),
            45,
            60,
            15,
        ).map(unpackSeries);

    const cluster: ClusterData = {
        id: "a",
        name: "A",
        available: true,
        start: 45,
        end: 60,
        step: 15,
        unavailable: [],
        services: [],
        machines: [{ id: "node", name: "Node", state: "Up" }],
        metrics: {
            filesystemTotal: samples([
                ["node", "/dev/vda1", "/", "100"],
                ["node", "/dev/vdb1", "/data", "200"],
                ["node", "/dev/vdc1", "/missing", "300"],
            ]),
            filesystemUsed: samples([
                ["node", "/dev/vdb1", "/data", "190"],
                ["node", "/dev/vda1", "/", "20"],
                ["other", "/dev/vdc1", "/missing", "300"],
            ]),
        },
    };

    const rows = filesystemRows(machineList([cluster, { ...cluster, id: "b" }]));
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((row) => row.key)).size).toBe(6);
    expect(rows.every((row) => !/[.[\]]/.test(row.key))).toBe(true);
    expect(
        rows.find((row) => row.machineKey === "a:node" && row.mountpoint === "/data"),
    ).toMatchObject({
        device: "/dev/vdb1",
        used: 190,
        total: 200,
        percent: 95,
        points: [
            { time: 45000, value: null },
            { time: 60000, value: 95 },
        ],
    });
    expect(rows.find((row) => row.mountpoint === "/missing")).toMatchObject({
        used: null,
        percent: null,
    });
    expect(filesystemRows(machineList([{ ...cluster, end: 105 }]))[0]?.percent).toBeNull();
});

it("keeps machine and service identities cluster-scoped and CPU above 100%, without replacing missing data with zero", () => {
    const base: ClusterData = {
        id: "a",
        name: "A",
        available: true,
        start: 0,
        end: 60,
        step: 15,
        unavailable: [],
        machines: [{ id: "node", name: "Node", state: "Up" }],
        services: [
            { id: "web", name: "Web", resource: null, icon: null, containers: [container({})] },
        ],
        metrics: {
            serviceCpu: [
                {
                    machineId: "node",
                    serviceId: "web",
                    container: "web-1",
                    points: [{ time: 60000, value: 120 }],
                },
            ],
            networkOut: [
                {
                    machineId: "node",
                    serviceId: "",
                    container: "",
                    points: [
                        { time: 45000, value: null },
                        { time: 60000, value: 2048 },
                    ],
                },
            ],
            diskWrite: [
                {
                    machineId: "node",
                    serviceId: "",
                    container: "",
                    points: [{ time: 60000, value: 1024 }],
                },
            ],
            disk: [
                {
                    machineId: "node",
                    serviceId: "",
                    container: "",
                    points: [{ time: 60000, value: 50 }],
                },
            ],
            diskTotal: [
                {
                    machineId: "node",
                    serviceId: "",
                    container: "",
                    points: [{ time: 60000, value: 100 }],
                },
            ],
        },
    };

    const machines = machineList([base, { ...base, id: "b" }]);
    expect(machines[0]?.key).not.toBe(machines[1]?.key);
    // Colors follow the name alone, so the same machine name matches across every chart.
    expect(machines[0]?.color).toBe(machines[1]?.color);
    const rows = serviceRows([base, { ...base, id: "b" }]);
    expect(rows[0]?.key).not.toBe(rows[1]?.key);
    expect(rows[0]).toMatchObject({ cpu: 120, memory: null, memoryPercent: null, networkIn: null });
    expect(percent(rows[0]?.cpu)).toBe("120%");
    expect(percent(0)).toBe("0%");
    expect(percent(0.0123)).toBe("0.012%");
    expect(percent(12.34)).toBe("12.3%");
    expect(percent(null)).toBe("—");
    expect(current(base.metrics.serviceCpu?.[0]?.points, 90, 15)).toBe(120);
    expect(current(base.metrics.serviceCpu?.[0]?.points, 105, 15)).toBeNull();
    const sent = chartSeries(machines, "networkOut");
    const written = chartSeries(machines, "diskWrite");
    expect(sent[0]?.points.map((point) => point.value)).toEqual([null, 2048]);
    expect(written[0]?.points[0]?.value).toBe(1024);
    expect(sent[0]?.machineKey).toBe(written[0]?.machineKey);
    expect(sent[0]?.machineKey).not.toBe(sent[1]?.machineKey);
    expect(sent[0]?.dashed).toBe(true);
    expect(written[0]?.dashed).toBe(true);
    expect(chartSeries(machines, "networkIn")[0]?.dashed).toBe(false);
    expect(chartSeriesRatio(machines, "disk", "diskTotal")[0]?.points[0]?.value).toBe(50);
});

it("combines a service's containers across machines and keeps each container's own usage", () => {
    const sample = (machineId: string, name: string, value: number) => ({
        machineId,
        serviceId: "web",
        container: name,
        points: [{ time: 60000, value }],
    });

    const cluster: ClusterData = {
        id: "a",
        name: "A",
        available: true,
        start: 0,
        end: 60,
        step: 15,
        unavailable: [],
        machines: [],
        services: [
            {
                id: "web",
                name: "Web",
                resource: null,
                icon: null,
                containers: [
                    container({ restarts: 2, memoryLimit: 1000 }),
                    container({
                        id: "c2",
                        name: "web-2",
                        machineId: "other",
                        machineName: "Other",
                        running: false,
                        state: "exited",
                        oomKilled: true,
                        memoryLimit: 1000,
                    }),
                ],
            },
        ],
        metrics: {
            serviceCpu: [sample("node", "web-1", 30), sample("other", "web-2", 20)],
            serviceMemory: [sample("node", "web-1", 400), sample("other", "web-2", 500)],
        },
    };

    const [row] = serviceRows([cluster]);
    expect(row).toMatchObject({
        cpu: 50,
        memory: 900,
        memoryLimit: 2000,
        memoryPercent: 45,
        running: 1,
        restarts: 2,
        oomKilled: 1,
        machines: ["Node", "Other"],
    });
    expect(row?.containers.map((item) => [item.name, item.cpu, item.memoryPercent])).toEqual([
        ["web-1", 30, 40],
        ["web-2", 20, 50],
    ]);

    // The machine filter narrows both the containers and the service totals.
    const [scoped] = serviceRows([cluster], "a:other");
    expect(scoped).toMatchObject({ cpu: 20, memory: 500, containers: [{ name: "web-2" }] });
    expect(serviceRows([cluster], "b:other")).toEqual([]);

    // Ungrouped, the table lists containers as rows of their own.
    expect(containerRows([row!])).toMatchObject([
        { name: "web-1", cpu: 30, memory: 400, running: 1, containers: [{ name: "web-1" }] },
        { name: "web-2", cpu: 20, memory: 500, running: 0, containers: [{ name: "web-2" }] },
    ]);
    expect(containerRows([scoped!])).toHaveLength(1);

    expect(containerLabel({ id: "0123456789abcdef", name: "" })).toBe("0123456789ab");

    const stopped = { ...row!, containers: [], running: 0 };
    expect(containerRows([stopped])).toEqual([stopped]);

    const memory = serviceSeries([cluster], [scoped!], ["serviceMemory"], rankMemory)[0];

    expect(memory?.label).toBe("Web");
    expect(memory?.points).toEqual([{ time: 60000, value: 500 }]);

    const network = serviceSeries(
        [cluster],
        [scoped!],
        ["serviceNetworkIn", "serviceNetworkOut"],
        rankTraffic,
    );

    expect(network.map((item) => item.label)).toEqual(["Web · RX", "Web · TX"]);
    expect(network.map((item) => item.dashed)).toEqual([false, true]);
});

it("maps ingress hostnames to per-service HTTP queries", () => {
    expect(
        serviceHosts(
            "App.example.com:8080/https, api.example.com:80/http, 5432:5432/tcp@host, 80/http",
        ),
    ).toEqual(["app.example.com", "api.example.com"]);
    expect(serviceHosts(undefined)).toEqual([]);
    expect(httpQueries("cluster", 15, 30, new Map([["web", []]]))).toBeNull();

    const queries = httpQueries("cluster", 15, 30, new Map([["web", ["app.example.com"]]]));
    expect(queries?.httpRequests.query).toContain(
        'caddy_http_request_duration_seconds_count{customer_id="cluster",host=~"app\\\\.example\\\\.com",handler="subroute"}',
    );
    // One scan grouped by host; services are summed from their hosts afterwards.
    expect(queries?.httpRequests).toMatchObject({ perHost: true });
    expect(queries?.httpRequests.query).toMatch(/^sum by \(host\) /);
    expect(queries?.httpErrors.query).toContain('code=~"5.."');
    expect(queries?.httpLatency).toMatchObject({ perHost: true, quantile: 0.95 });
    expect(queries?.httpLatency.query).toContain("sum by (host, le)");
    expect(queries?.httpLatencyP50.quantile).toBe(0.5);
    expect(queries?.httpLatencyP99.quantile).toBe(0.99);
    // The traffic page gets raw host series and sums them per service in the browser.
    expect(queries?.httpHostStatus.perHost).toBe(false);
    expect(queries?.httpHostStatus.query).toMatch(/^sum by \(host, status_class\) /);
    expect(queries?.httpHostBuckets).toMatchObject({ perHost: false, batched: true });
    expect(queries?.httpHostBuckets.query).toMatch(/^sum by \(host, le\) /);
});

it("sums each service's hosts and takes quantiles like PromQL", () => {
    // Buckets with 10 requests under 0.1s and 10 more under 1s: the median is the 0.1s bound.
    expect(
        histogramQuantile(0.5, [
            [0.1, 10],
            [1, 20],
            [Infinity, 20],
        ]),
    ).toBeCloseTo(0.1);
    expect(
        histogramQuantile(0.75, [
            [0.1, 10],
            [1, 20],
            [Infinity, 20],
        ]),
    ).toBeCloseTo(0.55);
    // A rank in the +Inf bucket answers with the highest finite bound.
    expect(
        histogramQuantile(0.99, [
            [0.1, 10],
            [Infinity, 20],
        ]),
    ).toBe(0.1);
    expect(
        histogramQuantile(0.5, [
            [0.1, 0],
            [Infinity, 0],
        ]),
    ).toBeNull();

    const hosts = new Map([
        ["web", ["a.example.com", "b.example.com"]],
        ["api", ["api.example.com"]],
        ["idle", ["idle.example.com"]],
    ]);

    const vector = (series: [Record<string, string>, string[]][]) =>
        JSON.stringify({
            status: "success",
            data: {
                resultType: "matrix",
                result: series.map(([metric, values]) => ({
                    metric,
                    values: values.map((value, index) => [index * 15, value]),
                })),
            },
        });

    const sums = parseServiceSeries(
        vector([
            [{ host: "a.example.com" }, ["1", "2"]],
            [{ host: "b.example.com" }, ["3", "NaN"]],
            [{ host: "api.example.com" }, ["5", "6"]],
            [{ host: "other.example.com" }, ["100", "100"]],
        ]),
        0,
        15,
        15,
        hosts,
    );

    expect(sums.map(({ serviceId, values }) => [serviceId, values])).toEqual([
        ["web", [4, 2]],
        ["api", [5, 6]],
    ]);

    // Both hosts' buckets are added up before the quantile, so it covers all of web's requests.
    const [latency] = parseServiceSeries(
        vector([
            [{ host: "a.example.com", le: "0.1" }, ["10"]],
            [{ host: "a.example.com", le: "1" }, ["10"]],
            [{ host: "a.example.com", le: "+Inf" }, ["10"]],
            [{ host: "b.example.com", le: "0.1" }, ["0"]],
            [{ host: "b.example.com", le: "1" }, ["10"]],
            [{ host: "b.example.com", le: "+Inf" }, ["10"]],
        ]),
        0,
        0,
        15,
        new Map([["web", ["a.example.com", "b.example.com"]]]),
        0.75,
    );

    expect(latency?.values[0]).toBeCloseTo(0.55);

    // Latency charts are queried a few hosts at a time; a service is never split across groups.
    const groups = hostGroups(
        new Map([
            ["a", ["1", "2"]],
            ["b", ["3"]],
            ["none", []],
            ["c", ["4", "5", "6"]],
        ]),
        3,
    );

    expect(groups.map((group) => [...group.keys()])).toEqual([["a", "b"], ["c"]]);
});

it("carries the last sample across short interior gaps so sparse series still draw", () => {
    const points = (values: (number | null)[], step = 30) =>
        values.map((value, index) => ({ time: index * step * 1000, value }));

    expect(bridgeGaps(points([10, null, 30])).map((point) => point.value)).toEqual([10, 10, 30]);
    expect(bridgeGaps(points([null, 10, null])).map((point) => point.value)).toEqual([
        null,
        10,
        null,
    ]);
    expect(bridgeGaps([])).toEqual([]);

    // A 5.5-minute outage stays a gap instead of drawing a straight line across it.
    const outage = points([10, ...Array<null>(11).fill(null), 30]);
    expect(
        bridgeGaps(outage)
            .slice(1, -1)
            .every((point) => point.value === null),
    ).toBe(true);

    // Alternating samples and single gaps (bursty traffic) connect into one line.
    const bursty = points([12, null, 14, null, 12]);
    expect(bursty.map((point) => point.value)).toEqual([12, null, 14, null, 12]);
    expect(bridgeGaps(bursty).map((point) => point.value)).toEqual([12, 12, 14, 14, 12]);
});

it("assembles per-procedure queries into cluster data, filling charts as metrics arrive", () => {
    const settled = { error: null, isPending: false };
    const window = { start: 0, end: 60, step: 15 };

    const cpu = {
        ...window,
        series: [{ machineId: "node", serviceId: "", container: "", points: [] }],
    };

    const metrics = metricNames.map((name) => {
        if (name === "cpu") return { data: cpu, ...settled };

        if (name === "memory")
            return { data: undefined, error: new Error("down"), isPending: false };

        return { data: undefined, error: null, isPending: true };
    });

    const cluster = assembleCluster(
        { id: "a", name: "A" },
        { data: [{ id: "node", name: "Node", state: "Up" }], ...settled },
        { data: undefined, error: new Error("down"), isPending: false },
        metrics,
    );

    expect(cluster).toMatchObject({
        available: true,
        start: 0,
        end: 60,
        step: 15,
        unavailable: ["Service inventory", "memory"],
        metrics: { cpu: cpu.series },
    });
    expect(cluster.reason).toBeUndefined();

    const loading = assembleCluster(
        { id: "a", name: "A" },
        { data: undefined, error: null, isPending: true },
        { data: undefined, error: null, isPending: true },
        metricNames.map(() => ({ data: undefined, error: null, isPending: true })),
    );

    expect(loading).toMatchObject({ available: false, machines: [], services: [] });
    expect(loading.reason).toBeUndefined();

    const failed = assembleCluster(
        { id: "a", name: "A" },
        { data: [], ...settled },
        { data: [], ...settled },
        metricNames.map(() => ({ data: undefined, error: new Error("down"), isPending: false })),
    );

    expect(failed.reason).toBe("unreachable");

    const uninitialized = assembleCluster(
        { id: "a", name: "A" },
        {
            data: undefined,
            error: new ORPCError("PRECONDITION_FAILED"),
            isPending: false,
        },
        { data: undefined, error: null, isPending: true },
        metricNames.map(() => ({ data: undefined, error: null, isPending: true })),
    );

    expect(uninitialized.reason).toBe("uninitialized");
});

it("detects MySQL metrics from a MySQL or MariaDB server and mysqld-exporter in any services", () => {
    const services = (...images: string[]) =>
        images.map((image, index) => ({
            id: `s${index}`,
            name: `service-${index}`,
            resource: null,
            icon: null,
            containers: [container({ image })],
        }));

    expect(hasMysqlExporter(services("mariadb:13.0", "prom/mysqld-exporter:v0.21.0"))).toBe(true);
    expect(hasMysqlExporter(services("mysql:9", "quay.io/prometheus/mysqld-exporter"))).toBe(true);
    expect(hasMysqlExporter(services("mariadb:13.0"))).toBe(false);
    expect(hasMysqlExporter(services("postgres:18", "prom/mysqld-exporter"))).toBe(false);
    expect(services("mariadb:13.0", "prom/mysqld-exporter").map(isMysqlExporter)).toEqual([
        false,
        true,
    ]);
});

it("reports machine usage in cores and bytes, and as a share of capacity", () => {
    const series = (value: number) => ({
        machineId: "node",
        serviceId: "",
        container: "",
        points: [{ time: 60000, value }],
    });

    const cluster: ClusterData = {
        id: "a",
        name: "A",
        available: true,
        start: 0,
        end: 60,
        step: 15,
        machines: [{ id: "node", name: "Node", state: "up" }],
        services: [],
        unavailable: [],
        metrics: {
            cpu: [series(150)],
            cores: [series(4)],
            memory: [series(512)],
            memoryTotal: [series(1024)],
        },
    };

    const usage = machinesUsage(machineList([cluster]));

    expect(usage.cpu).toEqual({ used: 1.5, total: 4, percent: 37.5 });
    expect(usage.memory).toEqual({ used: 512, total: 1024, percent: 50 });
    // No samples stay unknown rather than reading as 0%.
    expect(usage.disk).toEqual({ used: null, total: null, percent: null });
});

it("names a unit once when what is used and the whole share it", () => {
    const GiB = 1024 ** 3;

    expect(usedOfTotal(6.6 * GiB, 8 * GiB, bytes)).toBe("6.6 / 8 GiB");
    expect(usedOfTotal(512 * 1024 ** 2, 8 * GiB, bytes)).toBe("512 MiB / 8 GiB");
    expect(usedOfTotal(2.4 * GiB, 80 * GiB, bytes, "of")).toBe("2.4 of 80 GiB");
    expect(usedOfTotal(0.32, 4, cores)).toBe("0.32 / 4 cores");
});

it("keeps gauges populated through trailing nulls and healthy SWR lag, while expiring failed or overly stale metrics", () => {
    const trailingNull = [
        { time: 60_000, value: 34.3 },
        { time: 90_000, value: null },
    ];

    expect(current(trailingNull, 90, 30)).toBe(34.3);
    expect(current(trailingNull, 120, 30)).toBe(34.3);
    expect(current(trailingNull, 150, 30)).toBeNull();

    const names = ["cpu", "cores", "memory", "memoryTotal", "serviceCpu"] as const;

    const loaded = (end: number, value: number, error: Error | null = null) => ({
        data: {
            start: end - 3600,
            end,
            step: 30,
            series: [
                {
                    machineId: "node",
                    serviceId: "",
                    container: "",
                    points: [
                        { time: (end - 30) * 1000, value },
                        { time: end * 1000, value: null },
                    ],
                },
            ],
        },
        error,
        isPending: false,
    });

    const cluster = (serviceEnd: number, error: Error | null = null) =>
        assembleCluster(
            { id: "a", name: "A" },
            { data: [{ id: "node", name: "Node", state: "up" }], error: null, isPending: false },
            { data: [], error: null, isPending: false },
            [
                loaded(1000, 30, error),
                loaded(1000, 4, error),
                loaded(1000, 343, error),
                loaded(1000, 1000, error),
                loaded(serviceEnd, 10),
            ],
            names,
        );

    // Healthy 3-minute-old SWR responses stay valid when a fresh latest-only metric advances cluster.end.
    const cached = machinesUsage(machineList([cluster(1180)]));
    expect(cached.cpu).toEqual({ used: 0.3, total: 4, percent: 7.5 });
    expect(cached.memory).toEqual({ used: 343, total: 1000, percent: 34.3 });

    // A failed background refresh holding stale query.data expires against the advancing cluster.end.
    const failed = machinesUsage(machineList([cluster(1180, new Error("unreachable"))]));
    expect(failed.cpu).toEqual({ used: null, total: null, percent: null });
    expect(failed.memory).toEqual({ used: null, total: null, percent: null });

    // Even without an error, a metric trailing cluster.end past the 10-minute SWR TTL expires.
    const expired = machinesUsage(machineList([cluster(1700)]));
    expect(expired.cpu).toEqual({ used: null, total: null, percent: null });
    expect(expired.memory).toEqual({ used: null, total: null, percent: null });
});

it("grades usage against each resource's own limits", () => {
    expect(usageLevel("cpu", 64.9)).toBe("normal");
    expect(usageLevel("cpu", 65)).toBe("warning");
    expect(usageLevel("cpu", 90)).toBe("critical");
    expect(usageLevel("memory", 89)).toBe("normal");
    expect(usageLevel("disk", 85)).toBe("warning");
    expect(usageLevel("disk", null)).toBe("normal");
});

it("splits formatted values into number and unit for gauges", () => {
    expect(splitUnit("11.1 MiB/s")).toEqual({ number: "11.1", unit: "MiB/s" });
    expect(splitUnit("20.8%")).toEqual({ number: "20.8", unit: "%" });
    expect(splitUnit("1,024 B/s")).toEqual({ number: "1,024", unit: "B/s" });
    expect(splitUnit("—")).toEqual({ number: "—", unit: "" });
});

it("turns a dragged chart window into whole URL seconds, either direction", () => {
    expect(zoomWindow(1_700_000_090_500, 1_700_000_000_200)).toEqual({
        from: 1_700_000_000,
        to: 1_700_000_091,
    });
    // The API takes custom ranges of a minute or more, so a narrower drag widens around its middle.
    expect(zoomWindow(1_700_000_030_500, 1_700_000_000_200)).toEqual({
        from: 1_699_999_986,
        to: 1_700_000_046,
    });
});

it("splits CPU by mode across machines, as cores or a share of all cores", () => {
    const series = (machineId: string, value: number, mode?: string) => ({
        machineId,
        serviceId: "",
        container: "",
        mode,
        points: [{ time: 60000, value }],
    });

    const cluster: ClusterData = {
        id: "a",
        name: "A",
        available: true,
        start: 0,
        end: 60,
        step: 15,
        machines: [
            { id: "one", name: "One", state: "up" },
            { id: "two", name: "Two", state: "up" },
        ],
        services: [],
        unavailable: [],
        metrics: {
            cpuMode: [
                series("one", 150, "user"),
                series("two", 50, "user"),
                series("two", 100, "iowait"),
            ],
            cores: [series("one", 4), series("two", 4)],
        },
    };

    const machines = machineList([cluster]);

    const value = (rows: ReturnType<typeof cpuModeSeries>) =>
        Object.fromEntries(rows.map((row) => [row.label, row.points[0]?.value]));

    expect(value(cpuModeSeries(machines, false))).toEqual({ iowait: 1, user: 2 });
    expect(cpuModeSeries(machines, false).map((row) => row.label)).toEqual(["user", "iowait"]);
    expect(value(cpuModeSeries(machines, true))).toEqual({ iowait: 12.5, user: 25 });
});

it("turns totals into a percent series, its change over the range, and a range label", () => {
    const points = (values: (number | null)[]) =>
        values.map((value, index) => ({ time: index, value }));

    const used = ratioPoints(points([2, null, 3, 4]), points([8, 8, null, 8]), 100);

    expect(used.map((point) => point.value)).toEqual([25, null, null, 50]);
    expect(rangeChange(used)).toBe(25);
    expect(rangeChange(points([null, 7]))).toBeNull();
    expect([900, 3600, 21600, 259200].map(spanText)).toEqual(["15 min", "1 h", "6 h", "3 d"]);
});

it("averages a metric over the machines reporting at each timestamp", () => {
    const series = (machineId: string, values: (number | null)[]) => ({
        machineId,
        serviceId: "",
        container: "",
        points: values.map((value, index) => ({ time: index, value })),
    });

    const cluster: ClusterData = {
        id: "a",
        name: "A",
        available: true,
        start: 0,
        end: 60,
        step: 15,
        machines: [
            { id: "one", name: "One", state: "up" },
            { id: "two", name: "Two", state: "up" },
        ],
        services: [],
        unavailable: [],
        metrics: { load: [series("one", [1, 2, null]), series("two", [3, null, null])] },
    };

    // A machine without a sample doesn't drag the average toward zero.
    expect(averagePoints(machineList([cluster]), "load").map((point) => point.value)).toEqual([
        2,
        2,
        null,
    ]);
});

it("reads the sample in effect at a hovered time", () => {
    const points = [
        { time: 0, value: 1 },
        { time: 30, value: null },
        { time: 60, value: 3 },
    ];

    expect([-1, 0, 45, 59, 60, 90].map((time) => valueAt(points, time))).toEqual([
        null,
        1,
        null,
        null,
        3,
        3,
    ]);
});

it("stacks series into bands, keeping a timestamp nobody reported as a gap", () => {
    const points = (values: (number | null)[]) =>
        values.map((value, index) => ({ time: index, value }));

    const [user, system] = stackPoints([points([2, null, null]), points([3, 4, null])]);

    expect(user).toEqual([
        { time: 0, low: 0, high: 2 },
        { time: 1, low: 0, high: 0 },
        { time: 2, low: null, high: null },
    ]);
    // The top of the stack is the total, so it matches the CPU line.
    expect(system?.map((point) => point.high)).toEqual([5, 4, null]);
});

it("ends a bar halfway to its neighbours without covering missing samples", () => {
    // A sample is missing at 30, and the newest one is off the grid.
    const spans = barSpans([0, 10, 20, 40, 50, 54].map((time) => ({ time })));

    expect(spans.map(({ from, to }) => [from, to])).toEqual([
        [-5, 5],
        [5, 15],
        [15, 25],
        [35, 45],
        [45, 52],
        [52, 59],
    ]);
    expect(barSpans([{ time: 5 }])).toEqual([{ time: 5, from: 5, to: 5 }]);
});

it("reads missing status classes as zero and counts only 5xx against the success rate", () => {
    const total = [
        { time: 0, value: 10 },
        { time: 1, value: 0 },
        { time: 2, value: null },
        { time: 3, value: 4 },
    ];

    expect(partPoints(undefined, total).map(({ value }) => value)).toEqual([0, 0, null, 0]);
    expect(successPoints([{ time: 3, value: 1 }], total).map(({ value }) => value)).toEqual([
        100,
        null,
        null,
        75,
    ]);
    expect(
        maxPoints([
            [
                { time: 0, value: 1 },
                { time: 1, value: null },
            ],
            [
                { time: 0, value: 3 },
                { time: 1, value: null },
            ],
        ]),
    ).toEqual([
        { time: 0, value: 3 },
        { time: 1, value: null },
    ]);
});
