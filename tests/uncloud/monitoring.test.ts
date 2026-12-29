import template from "../../internal/monitoring/compose.yaml?raw";
import { createHash } from "node:crypto";
import type { ClusterInitializationConfiguration } from "@clowder/db/schema/index";
import { describe, expect, it } from "vite-plus/test";
import { parse, stringify } from "yaml";
import { postgresMetricTables } from "../../packages/api/src/observability";
import { readSqlRows } from "../../packages/uncloud/src/initialize-cluster";
import {
    ALLOY_SERVICE,
    GREPTIME_SERVICE,
    MONITORING_VERSION,
    renderMonitoringCompose,
} from "../../packages/uncloud/src/monitoring-compose";
import { storedMetricsPattern } from "../../packages/uncloud/src/stored-metrics";

const config: ClusterInitializationConfiguration = {
    machine: "machine-1",
    greptimeStorage: { type: "volume", source: "greptime-data" },
    alloyStorage: { type: "bind", source: "/srv/alloy" },
    retentionDays: 14,
};

// Workers only roll out a higher MONITORING_VERSION, so a template edit without a bump would never
// reach existing clusters. Changed the template? Bump MONITORING_VERSION and pin the new hash here.
it("pins the monitoring template to its MONITORING_VERSION", () => {
    const versions = {
        1: "17e27cf7c8be042d2b70b2ee270ca80b25ef25d3f07a3b427d8e49b48ae8d4f2",
        2: "d68af3e5a5ba727e2d9db16145950964cc3997af57f3193c4c28a1796aaf0454",
        3: "bb591647fc2fd3dbecf076c064bdeb27d0ec096a77fc50e7327352c02c1bd3f2",
        4: "b67c177f6786a12145e3934731efd53550f7bb534104323577c8a58e4e94f377",
        5: "7a388e90d306bf596825c90e88a192c66389d0fca9e49779104027f14d43f5ff",
        6: "64203c6c7b8766e33bb94c044758358c6a37e20d71ccf3a5b8bc1765a8a5a530",
        7: "4590fa546a8d94d6e28208aa8c737d679673099aec6bf43b4c69d95c4bbcdc0f",
        8: "06b8b62da7e8d2ad29a72fe3c3698a9728f0730ee02c929c4d2ecea5a80e2d62",
        9: "c13a07cbb14751eafd73daf4b691f4a958de10756d8130935cf5181617e6e79f",
        10: "a170bf27a198de0900b08e94daf9d7c68abbca391ec50bd6afc02dd3410250b5",
        11: "a57428d5b9e0a95499908359a7a99df27deb047b9b96c7c70b1fa67715a87836",
        12: "ec5621664758f7d6d633baadfbbc1183717ee43106ba07f3ede970a603bd97b4",
    };

    expect(createHash("sha256").update(template).digest("hex")).toBe(versions[MONITORING_VERSION]);
});

it("scrapes at the cluster's interval, 30s for clusters that never chose one", () => {
    const alloyFor = (settings: ClusterInitializationConfiguration) =>
        parse(
            renderMonitoringCompose(template, settings, "password", "cluster-1", "sidecar-token"),
        );

    expect(alloyFor(config).services[ALLOY_SERVICE].environment.SCRAPE_INTERVAL).toBe("30s");

    const fast = alloyFor({ ...config, scrapeIntervalSeconds: 15 });
    expect(fast.services[ALLOY_SERVICE].environment.SCRAPE_INTERVAL).toBe("15s");
    // Every scrape follows the setting; none is left at a fixed interval.
    expect(fast.configs.alloy_config.content).not.toMatch(/scrape_interval = "/);
});

it("drops postgres-exporter's per-table series, never a metric the charts query", () => {
    const rule = parse(template).configs.alloy_config.content.match(
        /prometheus\.relabel "exporters" \{\s*rule \{[^}]*regex\s*= "([^"]+)"\s*action\s*= "drop"/,
    );

    // Prometheus anchors relabel patterns at both ends.
    const dropped = new RegExp(`^(?:${rule?.[1]})$`);

    expect("pg_stat_user_tables_seq_scan").toMatch(dropped);
    expect("pg_statio_user_tables_heap_blocks_read").toMatch(dropped);

    for (const metric of [...postgresMetricTables, "mysql_global_status_queries", "up"]) {
        expect(metric).not.toMatch(dropped);
    }
});

it("stores every metric unless the cluster chose only the charted ones", () => {
    const storedFor = (settings: ClusterInitializationConfiguration) =>
        parse(renderMonitoringCompose(template, settings, "password", "cluster-1", "sidecar-token"))
            .services[ALLOY_SERVICE].environment.STORED_METRICS;

    expect(storedFor(config)).toBe(".*");
    expect(storedFor({ ...config, storedMetrics: "all" })).toBe(".*");
    expect(storedFor({ ...config, storedMetrics: "charted" })).toBe(storedMetricsPattern.charted);
});

it("keeps every host and container metric Clowder queries among the charted ones", () => {
    // Prometheus anchors relabel patterns at both ends.
    const kept = new RegExp(`^(?:${storedMetricsPattern.charted})$`);

    expect("node_zoneinfo_nr_free_pages").not.toMatch(kept);

    const sources = Object.values(
        import.meta.glob<string>("../../packages/{api,uncloud,workflows}/src/**/*.ts", {
            eager: true,
            query: "?raw",
            import: "default",
        }),
    ).join("\n");

    const queried = new Set(
        sources.match(/\b(?:node|container)_\w+_(?:bytes|total)\b|\bnode_load1\b/g),
    );

    expect(queried.size).toBeGreaterThan(15);

    for (const metric of queried) expect(metric).toMatch(kept);
});

it("returns SQL rows from all result sets in order, including nullable cells", () => {
    expect(
        readSqlRows(
            JSON.stringify({
                code: 0,
                output: [
                    {
                        records: {
                            rows: [
                                ["machine-1", 1],
                                ["machine-2", null],
                            ],
                        },
                    },
                    { affectedrows: 0 },
                    { records: { rows: [] } },
                    { records: { rows: [["machine-3", 2]] } },
                ],
            }),
        ),
    ).toEqual([
        ["machine-1", 1],
        ["machine-2", null],
        ["machine-3", 2],
    ]);
});

it.each([{ code: 0, output: [] }, { output: [{ affectedrows: 1 }] }])(
    "accepts successful SQL responses without records: %j",
    (response) => {
        expect(readSqlRows(JSON.stringify(response))).toEqual([]);
    },
);

it.each([
    ["nonzero status despite valid rows", { code: 1, output: [{ records: { rows: [[1]] } }] }],
    ["error despite successful status", { code: 0, error: "failed", output: [] }],
    ["missing output", { code: 0 }],
    ["null response", null],
    ["array response", []],
    ["string status", { code: "0", output: [] }],
    ["null error", { error: null, output: [] }],
    ["object output", { output: {} }],
    ["null output", { output: null }],
    ["null result set", { output: [null] }],
    ["null records", { output: [{ records: null }] }],
    ["string rows", { output: [{ records: { rows: "invalid" } }] }],
    ["null rows", { output: [{ records: { rows: null } }] }],
    ["scalar row", { output: [{ records: { rows: [1] } }] }],
    ["object row", { output: [{ records: { rows: [{ machine: "machine-1" }] } }] }],
    ["null row", { output: [{ records: { rows: [null] } }] }],
    [
        "malformed later result set",
        { output: [{ records: { rows: [[1]] } }, { records: { rows: [false] } }] },
    ],
])("rejects SQL responses with %s", (_name, response) => {
    expect(() => readSqlRows(JSON.stringify(response))).toThrow();
});

it.each(["", "not JSON", '{"output":['])("rejects malformed SQL JSON: %j", (response) => {
    expect(() => readSqlRows(response)).toThrow(SyntaxError);
});

it("renders the bundled monitoring template with isolated storage and private services", () => {
    const compose = parse(
        renderMonitoringCompose(template, config, "password", "cluster-1", "sidecar-token"),
    );

    expect(Object.keys(compose.services)).toEqual([GREPTIME_SERVICE, ALLOY_SERVICE]);
    expect(compose.name).toBe("clowder-monitoring");
    expect(compose.volumes).toEqual({ greptime_data: { name: "greptime-data" } });
    expect(compose.services[ALLOY_SERVICE].volumes[0]).toMatchObject({
        type: "bind",
        source: "/srv/alloy",
        bind: { create_host_path: false },
    });
    expect(compose.services[ALLOY_SERVICE].environment.GREPTIME_PASSWORD).toBe("password");
    expect(compose.services[ALLOY_SERVICE].environment.SIDECAR_TOKEN).toBe("sidecar-token");
    // Uncloud cluster metrics come from the local sidecar's proxy endpoint.
    expect(compose.configs.alloy_config.content).toContain('"/ucinternal/metrics"');
    expect(compose.configs.alloy_config.content).toContain(".m.sidecar.internal:80");
    // Docker's overlayfs handler cannot collect any container metrics without this socket.
    expect(compose.configs.alloy_config.content).toContain(
        'containerd_host = "/rootfs/run/containerd/containerd.sock"',
    );
    expect(compose.services[ALLOY_SERVICE].volumes).toContainEqual({
        type: "bind",
        source: "/",
        target: "/rootfs",
        read_only: true,
        bind: { propagation: "rslave" },
    });

    for (const service of Object.values(compose.services)) {
        expect(service).not.toHaveProperty("ports");
        expect(service).not.toHaveProperty("x-ports");
        expect(service).not.toHaveProperty("x-caddy");
    }
});

describe.each([GREPTIME_SERVICE, ALLOY_SERVICE])("%s template guards", (serviceName) => {
    it.each(["ports", "x-ports", "x-caddy"])("rejects public exposure through %s", (key) => {
        const input = parse(template);
        input.services[serviceName][key] =
            key === "x-caddy"
                ? "monitoring.example.test { reverse_proxy {{upstreams 4006}} }"
                : ["4006:4006"];

        expect(() =>
            renderMonitoringCompose(
                stringify(input),
                config,
                "password",
                "cluster-1",
                "sidecar-token",
            ),
        ).toThrow("Monitoring services must not publish host ports or ingress routes.");
    });

    it("rejects a missing required service", () => {
        const input = parse(template);
        delete input.services[serviceName];

        expect(() =>
            renderMonitoringCompose(
                stringify(input),
                config,
                "password",
                "cluster-1",
                "sidecar-token",
            ),
        ).toThrow("Monitoring template is missing required services.");
    });
});

it.each([
    ["volume", "volume"],
    ["volume", "bind"],
    ["bind", "volume"],
    ["bind", "bind"],
] as const)("renders Greptime %s and Alloy %s storage", (greptimeType, alloyType) => {
    const settings = {
        ...config,
        greptimeStorage: {
            type: greptimeType,
            source: greptimeType === "bind" ? "/srv/greptime" : "chosen-greptime",
        },
        alloyStorage: {
            type: alloyType,
            source: alloyType === "bind" ? "/srv/alloy" : "chosen-alloy",
        },
    } satisfies ClusterInitializationConfiguration;

    const compose = parse(
        renderMonitoringCompose(template, settings, "password", "cluster-1", "sidecar-token"),
    );

    const volumes: Record<string, { name: string }> = {};

    for (const [serviceName, storage, key, target] of [
        [GREPTIME_SERVICE, settings.greptimeStorage, "greptime_data", "/greptimedb_data"],
        [ALLOY_SERVICE, settings.alloyStorage, "alloy_data", "/var/lib/alloy/data"],
    ] as const) {
        if (storage.type === "volume") {
            volumes[key] = { name: storage.source };
            expect(compose.services[serviceName].volumes[0]).toEqual({
                type: "volume",
                source: key,
                target,
            });
        } else {
            expect(compose.services[serviceName].volumes[0]).toEqual({
                type: "bind",
                source: storage.source,
                target,
                bind: { create_host_path: false },
            });
        }
    }

    expect(compose.volumes).toEqual(volumes);
    expect(compose.services[ALLOY_SERVICE].volumes.slice(1)).toEqual(
        parse(template).services[ALLOY_SERVICE].volumes.slice(1),
    );
});

it.each([
    "/var/lib/alloy/data",
    "old-data:/var/lib/alloy/data",
    "old-data:/var/lib/alloy/data:rw",
    {
        type: "volume",
        source: "old-data",
        target: "/var/lib/alloy/data",
    },
])("replaces Alloy's data mount while preserving unrelated mounts: %j", (dataMount) => {
    const input = parse(template);

    const unrelated = [
        ...input.services[ALLOY_SERVICE].volumes.slice(1),
        "/srv/config:/etc/alloy/extra:ro",
    ];

    input.services[ALLOY_SERVICE].volumes = [...unrelated, dataMount];

    const compose = parse(
        renderMonitoringCompose(stringify(input), config, "password", "cluster-1", "sidecar-token"),
    );

    expect(compose.services[ALLOY_SERVICE].volumes).toEqual([
        {
            type: "bind",
            source: "/srv/alloy",
            target: "/var/lib/alloy/data",
            bind: { create_host_path: false },
        },
        ...unrelated,
    ]);
});

it.each([
    "/greptimedb_data",
    "old-data:/greptimedb_data:rw",
    { type: "volume", source: "old-data", target: "/greptimedb_data" },
])("preserves extra Greptime mounts when replacing its data mount: %j", (dataMount) => {
    const input = parse(template);

    const unrelated = {
        type: "bind",
        source: "/srv/greptime-config",
        target: "/etc/extra",
        read_only: true,
    };

    input.services[GREPTIME_SERVICE].volumes = [unrelated, dataMount];

    const compose = parse(
        renderMonitoringCompose(stringify(input), config, "password", "cluster-1", "sidecar-token"),
    );

    expect(compose.services[GREPTIME_SERVICE].volumes).toEqual([
        { type: "volume", source: "greptime_data", target: "/greptimedb_data" },
        unrelated,
    ]);
});

it("preserves Alloy mounts whose targets only share the data path prefix", () => {
    const input = parse(template);
    const unrelated = "/srv/backups:/var/lib/alloy/data-backup:ro";
    input.services[ALLOY_SERVICE].volumes.push(unrelated);

    const compose = parse(
        renderMonitoringCompose(stringify(input), config, "password", "cluster-1", "sidecar-token"),
    );

    expect(compose.services[ALLOY_SERVICE].volumes).toContain(unrelated);
});

it.each([
    "extra:/var/lib/alloy/extra",
    { type: "volume", source: "extra", target: "/var/lib/alloy/extra" },
])("preserves named-volume declarations used by unrelated Alloy mounts: %j", (extraMount) => {
    const input = parse(template);
    input.volumes.extra = { name: "alloy-extra", external: true };
    input.services[ALLOY_SERVICE].volumes.push(extraMount);

    const compose = parse(
        renderMonitoringCompose(stringify(input), config, "password", "cluster-1", "sidecar-token"),
    );

    expect(compose.services[ALLOY_SERVICE].volumes).toContainEqual(extraMount);
    expect(compose.volumes.extra).toEqual(input.volumes.extra);
});

it("keeps managed volume definitions still referenced by other mounts in bind mode", () => {
    const input = parse(template);
    input.volumes.greptime_data = { name: "existing-greptime", external: true };
    input.services[ALLOY_SERVICE].volumes.push("greptime_data:/mnt/greptime:ro");

    const compose = parse(
        renderMonitoringCompose(
            stringify(input),
            {
                ...config,
                greptimeStorage: { type: "bind", source: "/srv/greptime" },
            },
            "password",
            "cluster-1",
            "sidecar-token",
        ),
    );

    expect(compose.volumes).toEqual({ greptime_data: input.volumes.greptime_data });
    expect(compose.services[ALLOY_SERVICE].volumes).toContain("greptime_data:/mnt/greptime:ro");
});

it("sets cluster ownership, pins only Greptime, and leaves Alloy machine identity to Uncloud", () => {
    const input = parse(template);
    input.services[GREPTIME_SERVICE]["x-machines"] = ["old-machine", "other-machine"];
    input.services[GREPTIME_SERVICE].environment.CLOWDER_MONITORING_CLUSTER_ID = "old-cluster";
    Object.assign(input.services[ALLOY_SERVICE].environment, {
        CLOWDER_MONITORING_CLUSTER_ID: "old-cluster",
        CUSTOMER_ID: "old-customer",
        UNCLOUD_MACHINE_ID: "wrong-machine",
        MACHINE_ID: "wrong-machine",
        EXTRA_SETTING: "preserved",
    });

    const compose = parse(
        renderMonitoringCompose(stringify(input), config, "password", "cluster-1", "sidecar-token"),
    );

    const greptime = compose.services[GREPTIME_SERVICE];
    const alloy = compose.services[ALLOY_SERVICE];

    expect(greptime["x-machines"]).toEqual(["machine-1"]);
    expect(greptime.environment).toMatchObject({
        CLOWDER_MONITORING_CLUSTER_ID: "cluster-1",
        GREPTIMEDB_STANDALONE__USER_PROVIDER: "static_user_provider:cmd:clowder=password",
    });
    expect(alloy).not.toHaveProperty("x-machines");
    expect(alloy.deploy.mode).toBe("global");
    expect(alloy.environment).toMatchObject({
        CLOWDER_MONITORING_CLUSTER_ID: "cluster-1",
        CUSTOMER_ID: "cluster-1",
        GREPTIME_URL: "http://clowder-monitoring-greptimedb.internal:4006",
        GREPTIME_DB: "monitoring",
        GREPTIME_USERNAME: "clowder",
        GREPTIME_PASSWORD: "password",
        SIDECAR_TOKEN: "sidecar-token",
        EXTRA_SETTING: "preserved",
    });
    // The database holds the retention; a table created with its own would never follow a change.
    expect(compose.configs.alloy_config.content).not.toContain("ttl=");
    expect(alloy.environment).not.toHaveProperty("UNCLOUD_MACHINE_ID");
    expect(alloy.environment).not.toHaveProperty("MACHINE_ID");
    expect(compose.configs.alloy_config.content).toContain('sys.env("UNCLOUD_MACHINE_ID")');
});

it("scrapes exporters by their `-metrics` service name or a database exporter's port", () => {
    const alloy = parse(template).configs.alloy_config.content;

    const [, pattern] =
        /"__meta_docker_port_private"\]\s+separator\s+= ";"\s+regex\s+= "([^"]+)"/u.exec(alloy) ??
        [];

    // Relabel regexes are fully anchored; Docker container names start with a slash.
    const matches = (name: string, port = "") =>
        new RegExp(`^(?:${pattern})$`, "u").test(`${name};${port}`);

    expect(matches("/a1b2c3d4-e5f6a7b8-postgres-metrics-k3j9")).toBe(true);
    expect(matches("/a1b2c3d4-e5f6a7b8-postgres-metrics-k3j9", "9187")).toBe(true);
    expect(matches("/a1b2c3d4-e5f6a7b8-postgres-exporter-k3j9", "9187")).toBe(true);
    expect(matches("/a1b2c3d4-e5f6a7b8-mysqld-exporter-k3j9", "9104")).toBe(true);
    expect(matches("/a1b2c3d4-e5f6a7b8-postgres-k3j9", "5432")).toBe(false);
    expect(matches("/a1b2c3d4-e5f6a7b8-mariadb-k3j9", "3306")).toBe(false);
    expect(matches("/a1b2c3d4-e5f6a7b8-postgres-metrics-pre-deploy-k3j9")).toBe(false);
});
