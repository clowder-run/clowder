import type {
    ClusterInitializationConfiguration,
    MonitoringStorage,
} from "@clowder/db/schema/index";
import * as v from "valibot";
import { parse, stringify } from "yaml";
import { isString } from "./guards";
import { scrapeIntervalOf } from "./scrape-interval";
import { storedMetricsOf, storedMetricsPattern } from "./stored-metrics";

export const GREPTIME_SERVICE = "clowder-monitoring-greptimedb";

export const ALLOY_SERVICE = "clowder-monitoring-alloy";

export const MONITORING_DATABASE = "monitoring";

/**
 * Bump whenever internal/monitoring/compose.yaml or its rendering changes: workers roll a higher
 * version out to every initialized cluster, and never a lower one. The pinned-hash test in
 * tests/workflows/monitoring.test.ts fails until this is bumped alongside a template edit.
 */
export const MONITORING_VERSION = 12;

export const GREPTIME_USERNAME = "clowder";

export const DEFAULT_GREPTIME_VOLUME = "clowder-monitoring-greptime";

export const DEFAULT_ALLOY_VOLUME = "clowder-monitoring-alloy";

type ComposeService = {
    environment?: Record<string, string>;
    volumes?: Array<
        | string
        | { type: string; source: string; target: string; bind?: { create_host_path: boolean } }
    >;
    "x-machines"?: string[];
    ports?: string[];
    "x-ports"?: string[];
    "x-caddy"?: string;
};

type Compose = {
    name?: string;
    services: Record<string, ComposeService>;
    volumes?: Record<string, { name: string }>;
    configs: Record<string, { content: string }>;
};

function mount(storage: MonitoringStorage, target: string, key: string, compose: Compose) {
    if (storage.type === "bind") {
        return { type: "bind", source: storage.source, target, bind: { create_host_path: false } };
    }

    compose.volumes ??= {};
    compose.volumes[key] = { name: storage.source };

    return { type: "volume", source: key, target };
}

/** Render the trusted template in memory; the credential-bearing result is never persisted. */
export function renderMonitoringCompose(
    template: string,
    config: ClusterInitializationConfiguration,
    password: string,
    clusterId: string,
    sidecarToken: string,
) {
    const greptimeUrl = `http://${GREPTIME_SERVICE}.internal:4006`;

    const replacements = new Map([
        ["GREPTIME_USERNAME", GREPTIME_USERNAME],
        ["GREPTIME_PASSWORD", password],
        ["GREPTIME_URL", greptimeUrl],
        ["GREPTIME_DB", MONITORING_DATABASE],
        ["GREPTIME_MACHINE", config.machine],
        ["MONITORING_MACHINE", config.machine],
        ["CLUSTER_ID", clusterId],
        ["SCRAPE_INTERVAL", `${scrapeIntervalOf(config)}s`],
        ["STORED_METRICS", storedMetricsPattern[storedMetricsOf(config)]],
        ["SIDECAR_TOKEN", sidecarToken],
    ]);

    const substituted = template.replace(
        /\$\{([A-Z_]+)(?::[^}]*)?\}/g,
        (original, key: string) => replacements.get(key) ?? original,
    );

    // SAFETY: this is the repository-owned template, or an edit checkMonitoringTemplate accepted.
    const compose = parse(substituted, { merge: true }) as Compose;
    const greptime = compose.services[GREPTIME_SERVICE] ?? compose.services.greptimedb;
    const alloy = compose.services[ALLOY_SERVICE] ?? compose.services.alloy;

    if (!greptime || !alloy) throw new Error("Monitoring template is missing required services.");
    compose.services = { [GREPTIME_SERVICE]: greptime, [ALLOY_SERVICE]: alloy };
    compose.name = "clowder-monitoring";
    compose.volumes ??= {};

    // Uncloud placement matches a machine by name or ID.
    greptime["x-machines"] = [config.machine];

    const greptimeStorage = config.greptimeStorage ?? {
        type: "volume" as const,
        source: DEFAULT_GREPTIME_VOLUME,
    };

    const alloyStorage = config.alloyStorage ?? {
        type: "volume" as const,
        source: DEFAULT_ALLOY_VOLUME,
    };

    for (const [service, storage, target, key] of [
        [greptime, greptimeStorage, "/greptimedb_data", "greptime_data"],
        [alloy, alloyStorage, "/var/lib/alloy/data", "alloy_data"],
    ] as const) {
        service.volumes = [
            mount(storage, target, key, compose),
            ...(service.volumes ?? []).filter(
                (value) =>
                    (isString(value) ? (value.split(":")[1] ?? value) : value.target) !== target,
            ),
        ];
    }

    const volumeSources = new Set(
        [greptime, alloy].flatMap((service) =>
            (service.volumes ?? []).map((value) =>
                isString(value)
                    ? value.split(":")[0]
                    : value.type === "volume"
                      ? value.source
                      : undefined,
            ),
        ),
    );

    for (const key of Object.keys(compose.volumes)) {
        if (!volumeSources.has(key)) delete compose.volumes[key];
    }

    alloy.environment = {
        ...alloy.environment,
        GREPTIME_URL: greptimeUrl,
        GREPTIME_DB: MONITORING_DATABASE,
        GREPTIME_USERNAME,
        GREPTIME_PASSWORD: password,
        SIDECAR_TOKEN: sidecarToken,
        CUSTOMER_ID: clusterId,
    };
    delete alloy.environment.UNCLOUD_MACHINE_ID;
    delete alloy.environment.MACHINE_ID;

    for (const service of [greptime, alloy]) {
        service.environment = { ...service.environment, CLOWDER_MONITORING_CLUSTER_ID: clusterId };

        if (service.ports || service["x-ports"] || service["x-caddy"]) {
            throw new Error("Monitoring services must not publish host ports or ingress routes.");
        }
    }

    return stringify(compose);
}

const editedTemplate = v.object({
    services: v.strictObject({
        [GREPTIME_SERVICE]: v.looseObject({}),
        [ALLOY_SERVICE]: v.looseObject({}),
    }),
});

/** Throws unless the worker can deploy an edited monitoring Compose file. */
export function checkMonitoringTemplate(
    template: string,
    config: ClusterInitializationConfiguration,
) {
    if (!v.is(editedTemplate, parse(template, { merge: true })))
        throw new Error(
            `The file needs the services ${GREPTIME_SERVICE} and ${ALLOY_SERVICE}, and no others.`,
        );

    renderMonitoringCompose(template, config, "password", "cluster", "token");
}
