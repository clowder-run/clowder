import type { Database } from "@clowder/db";
import {
    getInitialization,
    getMonitoringVersion,
    prepareMonitoring,
    setMonitoringVersion,
    updateMonitoringPassword,
} from "@clowder/db/initialization";
import { hasSidecar, ucClient, UcApiError, unwrap, type UcClient, type Service } from "./index";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";
import {
    ALLOY_SERVICE,
    GREPTIME_SERVICE,
    MONITORING_DATABASE,
    MONITORING_VERSION,
    renderMonitoringCompose,
} from "./monitoring-compose";
import { decryptMonitoringPassword, encryptMonitoringPassword } from "./secrets";
import template from "../../../internal/monitoring/compose.yaml?raw";
import { sidecarTransport, sql } from "./greptime";

export { readSqlRows } from "./greptime";

import { createDeploymentLogBatcher } from "@clowder/db/deployments";
import { deployCompose } from "./deploy-compose";

export type DeployLogFn = (
    text: string,
    level?: "info" | "debug" | "error",
    event?: string,
) => Promise<void>;

export async function deployMonitoring(
    uc: UcClient,
    compose: string,
    signal: AbortSignal,
    credentials: string[],
    services?: string[],
    onLog?: DeployLogFn,
) {
    await deployCompose(
        uc,
        compose,
        signal,
        async (text, level, event) => {
            await onLog?.(text, level, event);
        },
        services,
        credentials,
    );
}

function healthy(service: Service, machines: string[], requireHealthcheck: boolean) {
    return machines.every((id) =>
        service.containers.some((entry) => {
            const state = v.parse(
                v.undefinedable(
                    v.object({
                        Running: v.exactOptional(v.boolean()),
                        Health: v.exactOptional(v.object({ Status: v.exactOptional(v.string()) })),
                    }),
                ),
                entry.container.State,
            );

            if (entry.machineId !== id || state?.Running !== true) return false;

            // Alloy ships no Docker healthcheck (its image has neither curl nor
            // wget), so Running is the only signal there. GreptimeDB does define
            // one, so it must report healthy. Either way the authenticated
            // ingestion check below is the real end-to-end readiness gate.
            return requireHealthcheck ? state.Health?.Status === "healthy" : true;
        }),
    );
}

async function inspect(uc: UcClient, id: string, signal: AbortSignal) {
    return unwrap(uc.GET("/api/v1/services/{id}", { params: { path: { id } }, signal }));
}

async function waitForService(
    uc: UcClient,
    name: string,
    machines: string[],
    signal: AbortSignal,
    requireHealthcheck: boolean,
) {
    for (let attempt = 0; attempt < 30; attempt++) {
        signal.throwIfAborted();
        const service = await inspect(uc, name, bounded(signal, 15_000));

        if (healthy(service, machines, requireHealthcheck)) return service;
        await delay(2_000, undefined, { signal });
    }

    throw new Error("Monitoring containers did not become healthy.");
}

// Sidecar calls get their own ceilings so a hung endpoint fails fast with a
// clear error instead of stalling the attempt forever. Combined with the
// attempt signal so cancellation still propagates.
// Installed by the Clowder sidecar; Alloy bind-mounts its directory (see compose.yaml).
const GEOIP_DATABASE = "/var/lib/clowder/geoip/country.mmdb";

// Sidecars from before the rename keep the database in /var/lib/stoat/geoip. Link the new path
// to it, so Alloy's bind mount finds it there until the sidecar is updated (which writes through).
const GEOIP_CHECK = `test -s ${GEOIP_DATABASE} || { test -s /var/lib/stoat/geoip/country.mmdb && test ! -e /var/lib/clowder/geoip && mkdir -p /var/lib/clowder && ln -s /var/lib/stoat/geoip /var/lib/clowder/geoip; }`;

// The monitoring version that renamed the services Caddy pushes its metrics to.
const RENAMED_MONITORING_VERSION = 4;

export function bounded(signal: AbortSignal, ms: number) {
    return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

/**
 * Alloy refuses to start without the GeoIP database, which the Clowder sidecar installs on every
 * machine. Returns the names of machines that lack it, e.g. because their sidecar is older.
 */
export async function machinesWithoutGeoip(
    uc: UcClient,
    machines: readonly { id: string; name: string }[],
    signal: AbortSignal,
) {
    const results = await Promise.all(
        machines.map(async (machine) => {
            const { exitCode } = await unwrap(
                uc.POST("/api/v1/machines/{id}/exec", {
                    params: { path: { id: machine.id } },
                    body: { command: ["sh", "-c", GEOIP_CHECK] },
                    signal,
                }),
            );

            return exitCode === 0 ? [] : [machine.name];
        }),
    );

    return results.flat();
}

// Whether every container of the service carries `ownership` (NAME=clusterId) in its environment.
function ownedBy(service: Service, ownership: string) {
    return (
        service.containers.length > 0 &&
        service.containers.every(({ container }) => {
            const config = v.parse(
                v.undefinedable(v.object({ Env: v.exactOptional(v.array(v.string())) })),
                container.Config,
            );

            return config?.Env?.includes(ownership) === true;
        })
    );
}

async function checkOwnership(uc: UcClient, clusterId: string, signal: AbortSignal) {
    const { items } = await unwrap(uc.GET("/api/v1/services", { signal }));

    for (const service of items.filter(
        (item) => item.name === GREPTIME_SERVICE || item.name === ALLOY_SERVICE,
    )) {
        if (
            !ownedBy(
                await inspect(uc, service.id, signal),
                `CLOWDER_MONITORING_CLUSTER_ID=${clusterId}`,
            )
        )
            throw new Error("Monitoring service names are already in use by another deployment.");
    }
}

// Monitoring deployed before the rename. The new services reuse its volumes (see the
// clowder_rebrand migration), so the old ones must stop first: two GreptimeDBs on one data
// directory corrupt it.
const LEGACY_SERVICES = ["stoat-monitoring-greptimedb", "stoat-monitoring-alloy"];

async function removeLegacyMonitoring(uc: UcClient, clusterId: string, signal: AbortSignal) {
    const { items } = await unwrap(uc.GET("/api/v1/services", { signal }));

    for (const service of items.filter((item) => LEGACY_SERVICES.includes(item.name))) {
        if (
            ownedBy(
                await inspect(uc, service.id, signal),
                `STOAT_MONITORING_CLUSTER_ID=${clusterId}`,
            )
        )
            await unwrap(
                uc.DELETE("/api/v1/services/{id}", {
                    params: { path: { id: service.id } },
                    signal,
                }),
            );
    }
}

export function createInitializeClusterHandler(
    db: Database,
    encryptionSecret: string,
    // rollout: only update already initialized clusters; first-time init has its own job.
    opts?: { deploymentId?: string; rollout?: boolean },
) {
    // Validate before accepting jobs, including when the database contains no requests yet.
    encryptMonitoringPassword("validation", encryptionSecret, "startup");

    // Best-effort narrative for the deployment detail view. Failures here must
    // never fail the deployment itself.
    const logs = opts?.deploymentId ? createDeploymentLogBatcher(db, opts.deploymentId) : undefined;

    const log: DeployLogFn = async (text, level, event) => logs?.push(text, level, event);

    return async (clusterId: string, signal: AbortSignal) => {
        const lock = await db.$client.connect();
        let acquired = false;

        try {
            const result = await lock.query(
                "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
                [`stoat:initialize:${clusterId}`],
            );

            acquired = result.rows[0]?.acquired === true;

            if (!acquired) throw new Error("Cluster initialization is already running.");
            signal.throwIfAborted();
            const cluster = await getInitialization(db, clusterId);

            if (!hasSidecar(cluster)) throw new Error("Only Uncloud clusters run this.");

            // Initialized clusters only re-run to roll out a newer monitoring version, never an
            // older one: a worker from before an update must not undo what a newer one deployed.
            const reconciling = Boolean(cluster.initializedAt);

            if (!reconciling && opts?.rollout) return;

            const deployedVersion = reconciling ? await getMonitoringVersion(db, clusterId) : 0;

            if (reconciling && deployedVersion >= MONITORING_VERSION) {
                await log("Cluster is already initialized; nothing to do.");

                return;
            }

            await log(
                reconciling
                    ? "Rolling out the updated monitoring stack."
                    : "Starting cluster monitoring initialization.",
            );
            const config = cluster.initializationConfiguration!;

            const uc = ucClient(cluster.sidecarUrl, {
                token: cluster.sidecarToken,
                certificate: cluster.sidecarCertificate,
            });

            const machines = await unwrap(
                uc.GET("/api/v1/machines", {
                    params: { query: { available: true } },
                    signal: bounded(signal, 30_000),
                }),
            );

            // Legacy configurations may hold an ID; Uncloud resolves either the same way.
            const target = machines.items.find(
                (machine) => machine.name === config.machine || machine.id === config.machine,
            );

            if (!target) {
                throw new Error("The selected monitoring machine is unavailable.");
            }

            await log(
                `Using machine "${target.name}" for GreptimeDB storage (${config.retentionDays}-day retention).`,
            );
            await checkOwnership(uc, clusterId, bounded(signal, 60_000));

            const withoutGeoip = await machinesWithoutGeoip(
                uc,
                machines.items,
                bounded(signal, 60_000),
            );

            if (withoutGeoip.length) {
                const message = `Update the Clowder sidecar on ${withoutGeoip.join(", ")}: it installs the GeoIP database Alloy needs.`;
                await log(message, "error");
                throw new Error(message);
            }

            await removeLegacyMonitoring(uc, clusterId, bounded(signal, 120_000));

            const state = await prepareMonitoring(
                db,
                clusterId,
                encryptMonitoringPassword(
                    randomBytes(32).toString("hex"),
                    encryptionSecret,
                    clusterId,
                ),
                template,
            );

            let password: string;

            try {
                password = decryptMonitoringPassword(
                    state.encryptedPassword,
                    encryptionSecret,
                    clusterId,
                );
            } catch {
                // App secret rotated since issuance: re-issue credentials and
                // redeploy with them instead of failing forever.
                password = randomBytes(32).toString("hex");
                await updateMonitoringPassword(
                    db,
                    clusterId,
                    encryptMonitoringPassword(password, encryptionSecret, clusterId),
                );
                await log("Stored monitoring credentials were unreadable; issued fresh ones.");
            }

            const compose = renderMonitoringCompose(
                template,
                config,
                password,
                clusterId,
                cluster.sidecarToken,
            );

            await log("Deploying GreptimeDB…");
            await deployMonitoring(
                uc,
                compose,
                bounded(signal, 10 * 60_000),
                [password, cluster.sidecarToken],
                [GREPTIME_SERVICE],
                log,
            );
            await log("Waiting for GreptimeDB to become healthy…");

            // Uncloud reports container placement by machine ID.
            await waitForService(uc, GREPTIME_SERVICE, [target.id], bounded(signal, 90_000), true);

            await log("GreptimeDB is healthy. Creating monitoring database…");

            // The sidecar reaches GreptimeDB by its internal DNS name, which can
            // trail a fresh container by a few seconds on other machines. The
            // sidecar answers 502 while it cannot connect; anything else is real.
            for (let attempt = 1; ; attempt++) {
                try {
                    await sql(
                        sidecarTransport(uc),
                        password,
                        `CREATE DATABASE IF NOT EXISTS ${MONITORING_DATABASE} WITH (ttl = '${config.retentionDays}d')`,
                        bounded(signal, 60_000),
                    );
                    break;
                } catch (error) {
                    if (attempt === 10 || !(error instanceof UcApiError) || error.status !== 502)
                        throw error;
                    await delay(3_000, undefined, { signal });
                }
            }

            // CREATE IF NOT EXISTS leaves an existing database untouched, so
            // enforce the configured retention on every run. This is what makes
            // retention changes apply when initialization is re-run.
            await sql(
                sidecarTransport(uc),
                password,
                `ALTER DATABASE ${MONITORING_DATABASE} SET 'ttl'='${config.retentionDays}d'`,
                bounded(signal, 60_000),
            );
            await log("Deploying Alloy collectors…");
            await deployMonitoring(
                uc,
                compose,
                bounded(signal, 10 * 60_000),
                [password, cluster.sidecarToken],
                undefined,
                log,
            );
            // Alloy labels telemetry with UNCLOUD_MACHINE_ID, so readiness compares IDs.
            const expectedMachines = machines.items.map((machine) => machine.id);
            await log(`Waiting for Alloy collectors on ${expectedMachines.length} machine(s)…`);
            await waitForService(
                uc,
                ALLOY_SERVICE,
                expectedMachines,
                bounded(signal, 90_000),
                false,
            );
            // Readiness includes end-to-end authenticated ingestion, not just processes.
            await log("Verifying metrics and log ingestion…");

            for (let attempt = 0; attempt < 40; attempt++) {
                signal.throwIfAborted();

                try {
                    const querySignal = bounded(signal, 60_000);

                    const metrics = await sql(
                        sidecarTransport(uc),
                        password,
                        `SELECT DISTINCT machine_id FROM ${MONITORING_DATABASE}.node_uname_info`,
                        querySignal,
                    );

                    const logs = await sql(
                        sidecarTransport(uc),
                        password,
                        `SELECT COUNT(*) FROM ${MONITORING_DATABASE}.docker_logs`,
                        querySignal,
                    );

                    if (
                        expectedMachines.every((id) => metrics.some((row) => row[0] === id)) &&
                        Number(logs[0]?.[0]) > 0
                    ) {
                        await log(
                            `Ingestion verified on ${expectedMachines.length} machine(s). Monitoring is ready.`,
                        );
                        // Persist the source template, never the rendered monitoring credentials.
                        await db.$client.query(
                            "UPDATE resources SET spec = $1, draft_spec = $1, updated_at = now() WHERE id = $2",
                            [template, state.resourceId],
                        );
                        await setMonitoringVersion(db, clusterId, MONITORING_VERSION, config);

                        // Clowder never restarts ingress on its own; the Ingress card warns too.
                        if (reconciling && deployedVersion < RENAMED_MONITORING_VERSION)
                            await log(
                                "Caddy still pushes HTTP metrics to the collector's old name. Deploy the cluster's Caddy resource to record HTTP traffic again.",
                            );

                        return;
                    }
                } catch {
                    signal.throwIfAborted();
                }

                if (attempt > 0 && attempt % 10 === 0) {
                    await log(`Still verifying ingestion (attempt ${attempt + 1}/40)…`);
                }

                await delay(3_000, undefined, { signal });
            }

            throw new Error("Monitoring ingestion could not be verified.");
        } catch (error) {
            signal.throwIfAborted();
            // The summary error is redacted; keep the real cause in server and deployment logs.
            console.error(`[initialize] cluster ${clusterId} failed:`, error);
            await log(error instanceof Error ? error.message : String(error), "error");
            // Intentionally redact underlying database, Compose and HTTP errors.
            throw new Error(
                "Cluster monitoring initialization failed. Check the selected machine and sidecar connectivity, then retry.",
            );
        } finally {
            // Before the caller logs how it ended.
            await logs?.flush();

            try {
                if (acquired)
                    await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
                        `stoat:initialize:${clusterId}`,
                    ]);
            } finally {
                lock.release();
            }
        }
    };
}
