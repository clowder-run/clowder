import { appSecret } from "@clowder/config/env";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { createDeployment } from "@clowder/db/deployments";
import {
    clusterMonitoring,
    clusters,
    resources,
    type ClusterInitializationConfiguration,
} from "@clowder/db/schema/index";
import { unwrap } from "@clowder/uncloud";
import { MONITORING_TEMPLATE } from "@clowder/uncloud/initialize-cluster";
import {
    checkMonitoringTemplate,
    GREPTIME_USERNAME,
    MONITORING_DATABASE,
    MONITORING_VERSION,
} from "@clowder/uncloud/monitoring-compose";
import { scrapeIntervals } from "@clowder/uncloud/scrape-interval";
import { DEFAULT_STORED_METRICS, storedMetrics } from "@clowder/uncloud/stored-metrics";
import { setRetention, sidecarTransport } from "@clowder/uncloud/greptime";
import { decryptMonitoringPassword } from "@clowder/uncloud/secrets";
import { queueClusterInitialization } from "@clowder/workflows/runtime";
import { and, eq, inArray, sql as drizzleSql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import * as v from "valibot";
import { audit } from "../../audit";
import { organizationProcedure, uncloudClient, uncloudMiddleware } from "../..";
import { assertScope, scope, type Access } from "../../scopes";
import { assertSpecVisible } from "../../secrets";
import { gitText } from "../connections";

const clusterInput = v.object({ clusterId: v.pipe(v.string(), v.uuid()) });

/** Saved configurations may predate names and still hold a machine ID; show the name. */
export function machineName(machines: { id: string; name: string }[], nameOrId: string) {
    return machines.find((machine) => machine.id === nameOrId)?.name ?? nameOrId;
}

const storageInput = v.pipe(
    v.object({
        type: v.picklist(["volume", "bind"]),
        source: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(240)),
    }),
    v.check(
        ({ type, source }) =>
            type === "volume"
                ? /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(source)
                : /^\/(?:srv|mnt|data|opt|var\/lib)\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(
                      source,
                  ) &&
                  !source.split("/").some((part) => part === ".." || part === ".") &&
                  !/^\/var\/lib\/(?:docker|containerd)(?:\/|$)/.test(source),
        "Use a valid volume name or a dedicated absolute data path under /srv, /mnt, /data, /opt, or /var/lib.",
    ),
);

export const DEFAULT_GREPTIME_VOLUME = "clowder-monitoring-greptime";

export const DEFAULT_ALLOY_VOLUME = "clowder-monitoring-alloy";

export const initializationConfigurationInput = v.pipe(
    v.object({
        machine: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
        greptimeStorage: v.optional(storageInput),
        alloyStorage: v.optional(storageInput),
        retentionDays: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(365)),
        scrapeIntervalSeconds: v.optional(v.picklist(scrapeIntervals)),
        storedMetrics: v.optional(v.picklist(storedMetrics)),
    }),
    v.check(
        (config) =>
            (config.greptimeStorage?.source ?? DEFAULT_GREPTIME_VOLUME) !==
            (config.alloyStorage?.source ?? DEFAULT_ALLOY_VOLUME),
        "Greptime and Alloy must use separate storage locations.",
    ),
);

/** What editing monitoring's Compose file takes on `resources`, besides `clusters:write`. */
export const monitoringEditActions = ["write", "deploy", "secrets"] as const;

export const initializationRouter = {
    getInitializationOptions: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(clusterInput)
        .use(uncloudMiddleware)
        .handler(async ({ context: { db, uc, organizationId }, input }) => {
            const [cluster] = await db
                .select({ configuration: clusters.initializationConfiguration })
                .from(clusters)
                .where(
                    and(
                        eq(clusters.id, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                );

            const machines = await unwrap(
                uc.GET("/api/v1/machines", {
                    params: { query: { available: true } },
                    signal: AbortSignal.timeout(15_000),
                }),
            );

            const configuration = cluster?.configuration ?? null;

            return {
                machines: machines.items.map(({ name, state }) => ({ name, state })),
                configuration: configuration && {
                    ...configuration,
                    machine: machineName(machines.items, configuration.machine),
                },
            };
        }),
    initializeCluster: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.initialize", "cluster"))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                configuration: initializationConfigurationInput,
            }),
        )
        .use(uncloudMiddleware)
        .handler(async ({ context: { db, uc, organizationId }, input }) => {
            const machines = await unwrap(
                uc.GET("/api/v1/machines", {
                    params: { query: { available: true } },
                    signal: AbortSignal.timeout(15_000),
                }),
            );

            if (!machines.items.some((machine) => machine.name === input.configuration.machine)) {
                throw new ORPCError("BAD_REQUEST", {
                    message: "Choose an available machine from this cluster.",
                });
            }

            // Saved explicitly: a configuration without the choice predates it and keeps everything.
            const configuration = {
                ...input.configuration,
                storedMetrics: input.configuration.storedMetrics ?? DEFAULT_STORED_METRICS,
            };

            // The saved request is the durable outbox: committing it is sufficient even
            // if the worker or its queue connection is temporarily unavailable.
            const requestedAt = new Date();

            const result = await db.transaction(async (tx) => {
                const [cluster] = await tx
                    .update(clusters)
                    .set({
                        initializationConfiguration: configuration,
                        initializationRequestedAt: requestedAt,
                        initializationStatus: "queued",
                        initializationError: null,
                    })
                    .where(
                        and(
                            eq(clusters.id, input.clusterId),
                            eq(clusters.organizationId, organizationId),
                            eq(clusters.initializationStatus, "uninitialized"),
                        ),
                    )
                    .returning({ id: clusters.id });

                if (!cluster)
                    throw new ORPCError("CONFLICT", {
                        message:
                            "Initialization was already requested. Retry the existing initialization instead.",
                    });

                // Every request gets its own deployment row so the cluster page can
                // show history with per-attempt logs.
                const deployment = await createDeployment(tx, {
                    clusterId: cluster.id,
                    name: "InitializeCluster",
                    jobId: `${cluster.id}:${requestedAt.toISOString()}`,
                    configuration,
                });

                return {
                    id: cluster.id,
                    initializationStatus: "queued" as const,
                    deploymentId: deployment.id,
                };
            });

            await queueClusterInitialization(result.id, requestedAt).catch(() => {});

            return result;
        }),
    retryInitialization: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.retry_initialization", "cluster"))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                configuration: v.optional(initializationConfigurationInput),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const { configuration } = input;

            if (configuration) {
                // The sidecar client stays a handler local: putting UcClient
                // into the procedure context would push the whole app router
                // past the compiler's maximum serialized type length (TS7056).
                const [cluster] = await db
                    .select({
                        sidecarUrl: clusters.sidecarUrl,
                        sidecarToken: clusters.sidecarToken,
                        sidecarCertificate: clusters.sidecarCertificate,
                    })
                    .from(clusters)
                    .where(
                        and(
                            eq(clusters.id, input.clusterId),
                            eq(clusters.organizationId, organizationId),
                        ),
                    )
                    .limit(1);

                if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

                const uc = uncloudClient(cluster);

                const machines = await unwrap(
                    uc.GET("/api/v1/machines", {
                        params: { query: { available: true } },
                        signal: AbortSignal.timeout(15_000),
                    }),
                );

                if (!machines.items.some((machine) => machine.name === configuration.machine)) {
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Choose an available machine from this cluster.",
                    });
                }
            }

            return requeueInitialization(db, organizationId, input.clusterId, { configuration });
        }),
    /**
     * Deploys an edited Compose file for monitoring, which Clowder's updates then leave alone; null
     * goes back to Clowder's own.
     */
    updateMonitoringSpec: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.update_monitoring_spec", "cluster"))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                spec: v.nullable(gitText),
                // The file the edit started from; a save over someone else's change is refused.
                expectedSpec: v.nullable(v.string()),
            }),
        )
        .handler(({ context: { access, db, organizationId }, input }) => {
            // The file runs on every machine with host access and gets the sidecar's token, so it
            // takes what deploying any other Compose file on the cluster does.
            for (const action of monitoringEditActions)
                assertScope(access.grants, { domain: "resources", action, orgWideOnly: true });

            return requeueInitialization(db, organizationId, input.clusterId, {
                edit: { access, spec: input.spec, expectedSpec: input.expectedSpec },
            });
        }),
    updateRetention: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.update_retention", "cluster", ["retentionDays"]))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                retentionDays: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(365)),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({
                    id: clusters.id,
                    sidecarUrl: clusters.sidecarUrl,
                    sidecarToken: clusters.sidecarToken,
                    sidecarCertificate: clusters.sidecarCertificate,
                    configuration: clusters.initializationConfiguration,
                })
                .from(clusters)
                .where(
                    and(
                        eq(clusters.id, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            const [monitoring] = await db
                .select({
                    resourceId: clusterMonitoring.resourceId,
                    encryptedPassword: clusterMonitoring.encryptedPassword,
                })
                .from(clusterMonitoring)
                .where(eq(clusterMonitoring.clusterId, cluster.id))
                .limit(1);

            if (!monitoring || !cluster.configuration)
                throw new ORPCError("CONFLICT", {
                    message: "Initialize monitoring before changing retention.",
                });

            if (cluster.configuration.retentionDays === input.retentionDays)
                return { retentionDays: input.retentionDays };

            let password: string | null = null;

            try {
                password = decryptMonitoringPassword(
                    monitoring.encryptedPassword,
                    appSecret(),
                    cluster.id,
                );
            } catch {
                password = null;
            }

            if (!password)
                throw new ORPCError("CONFLICT", {
                    message:
                        "The stored monitoring password can't be decrypted. Reinitialize monitoring to get a new one.",
                });

            const uc = uncloudClient(cluster);

            try {
                await setRetention(
                    sidecarTransport(uc),
                    password,
                    input.retentionDays,
                    AbortSignal.timeout(60_000),
                );
            } catch {
                throw new ORPCError("INTERNAL", {
                    message: "Could not reach GreptimeDB. Check sidecar connectivity and retry.",
                });
            }

            await db.transaction(async (tx) => {
                const [saved] = await tx
                    .update(clusters)
                    .set({
                        initializationConfiguration: withConfigurationKey(
                            "retentionDays",
                            input.retentionDays,
                        ),
                    })
                    .where(eq(clusters.id, cluster.id))
                    .returning({ configuration: clusters.initializationConfiguration });

                await tx
                    .update(resources)
                    .set({ settings: saved?.configuration, updatedAt: new Date() })
                    .where(eq(resources.id, monitoring.resourceId));
            });

            return { retentionDays: input.retentionDays };
        }),
    updateScrapeInterval: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.update_scrape_interval", "cluster", ["scrapeIntervalSeconds"]))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                scrapeIntervalSeconds: v.picklist(scrapeIntervals),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const { clusterId, scrapeIntervalSeconds } = input;

            await updateCollector(
                db,
                organizationId,
                clusterId,
                "scrapeIntervalSeconds",
                scrapeIntervalSeconds,
            );

            return { scrapeIntervalSeconds };
        }),
    updateStoredMetrics: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.update_stored_metrics", "cluster", ["storedMetrics"]))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                storedMetrics: v.picklist(storedMetrics),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            await updateCollector(
                db,
                organizationId,
                input.clusterId,
                "storedMetrics",
                input.storedMetrics,
            );

            return { storedMetrics: input.storedMetrics };
        }),
};

/** Saves a setting of the cluster's Alloy and has the worker redeploy it. */
async function updateCollector(
    db: Database,
    organizationId: string,
    clusterId: string,
    key: "scrapeIntervalSeconds" | "storedMetrics",
    value: number | string,
) {
    const [cluster] = await db
        .select({
            id: clusters.id,
            configuration: clusters.initializationConfiguration,
            resourceId: clusterMonitoring.resourceId,
        })
        .from(clusters)
        .leftJoin(clusterMonitoring, eq(clusterMonitoring.clusterId, clusters.id))
        .where(and(eq(clusters.id, clusterId), eq(clusters.organizationId, organizationId)))
        .limit(1);

    if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

    const { configuration, resourceId } = cluster;

    if (!configuration || !resourceId)
        throw new ORPCError("CONFLICT", {
            message: "Initialize monitoring before changing its settings.",
        });

    if (configuration[key] === value) return;

    await db.transaction(async (tx) => {
        const [saved] = await tx
            .update(clusters)
            .set({
                initializationConfiguration: withConfigurationKey(key, value),
            })
            .where(eq(clusters.id, cluster.id))
            .returning({ configuration: clusters.initializationConfiguration });

        await tx
            .update(resources)
            .set({ settings: saved?.configuration, updatedAt: new Date() })
            .where(eq(resources.id, resourceId));

        // Alloy only picks up new settings when redeployed. One version behind makes the
        // worker's next sweep roll the stack out again from this configuration, and unlike
        // re-running initialization the cluster stays monitored meanwhile.
        await tx
            .update(clusterMonitoring)
            .set({
                // Never raise it: a cluster that is further behind keeps its own catch-up.
                templateVersion: drizzleSql`least(coalesce(${clusterMonitoring.templateVersion}, 0), ${MONITORING_VERSION - 1})`,
            })
            .where(eq(clusterMonitoring.clusterId, cluster.id));
    });
}

/**
 * One key of a cluster's monitoring configuration, set in place: retention and the collector's
 * settings are saved separately, and writing back a whole stale copy would undo a concurrent save.
 */
function withConfigurationKey(
    key: "retentionDays" | "scrapeIntervalSeconds" | "storedMetrics",
    value: number | string,
) {
    return drizzleSql`jsonb_set(${clusters.initializationConfiguration}, ${`{${key}}`}::text[], ${JSON.stringify(value)}::jsonb)`;
}

const monitoringFallbackHttpUrl = "http://clowder-monitoring-greptimedb.internal:4000";

/** Dashboard/SQL endpoint derived from the stored ingest URL (same host, port 4000). */
function dashboardUrlFor(ingestUrl: string | null) {
    if (!ingestUrl) return monitoringFallbackHttpUrl;

    try {
        const url = new URL(ingestUrl);
        url.port = "4000";
        url.pathname = "";
        url.search = "";

        return url.toString().replace(/\/$/, "");
    } catch {
        return monitoringFallbackHttpUrl;
    }
}

export const monitoringRouter = {
    getMonitoringConnection: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.reveal_monitoring", "cluster"))
        .input(clusterInput)
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({ id: clusters.id, greptimeUrl: clusters.greptimeUrl })
                .from(clusters)
                .where(
                    and(
                        eq(clusters.id, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            const [monitoring] = await db
                .select()
                .from(clusterMonitoring)
                .where(eq(clusterMonitoring.clusterId, cluster.id))
                .limit(1);

            if (!monitoring) return { configured: false as const };

            // A null password means the app secret rotated since issuance; re-running
            // initialization issues fresh credentials.
            let password: string | null = null;

            try {
                password = decryptMonitoringPassword(
                    monitoring.encryptedPassword,
                    appSecret(),
                    cluster.id,
                );
            } catch {
                password = null;
            }

            return {
                configured: true as const,
                database: MONITORING_DATABASE,
                username: GREPTIME_USERNAME,
                ingestUrl:
                    cluster.greptimeUrl ?? "http://clowder-monitoring-greptimedb.internal:4006",
                httpUrl: dashboardUrlFor(cluster.greptimeUrl),
                password,
            };
        }),
};

type MonitoringEdit = { access: Access; spec: string | null; expectedSpec: string | null };

/** Has the worker set monitoring up again, from a new configuration or Compose file if given. */
async function requeueInitialization(
    db: Database,
    organizationId: string,
    clusterId: string,
    {
        configuration,
        edit,
    }: { configuration?: ClusterInitializationConfiguration; edit?: MonitoringEdit },
) {
    const requestedAt = new Date();

    const result = await db.transaction(async (tx) => {
        const update: PgUpdateSetSource<typeof clusters> = {
            initializationRequestedAt: requestedAt,
            initializationStatus: "queued",
            initializationError: null,
            // A ready cluster being re-run must look uninitialized to
            // the worker outbox (which only picks up NULL
            // initializedAt) until this attempt succeeds again.
            initializedAt: null,
        };

        if (configuration) update.initializationConfiguration = configuration;

        const [cluster] = await tx
            .update(clusters)
            .set(update)
            .where(
                and(
                    eq(clusters.id, clusterId),
                    eq(clusters.organizationId, organizationId),
                    inArray(clusters.initializationStatus, ["failed", "ready"]),
                ),
            )
            .returning({
                id: clusters.id,
                configuration: clusters.initializationConfiguration,
            });

        if (!cluster || !cluster.configuration)
            throw new ORPCError("CONFLICT", {
                message:
                    "Only failed or ready initialization can be re-run, and a saved configuration is required when no new one is provided.",
            });

        if (edit) await saveMonitoringSpec(tx, cluster.id, cluster.configuration, edit);

        // Keep the internal monitoring snapshot aligned with a replaced
        // configuration. The worker redeploys from the cluster row, so
        // this is display state only.
        if (configuration) {
            const [monitoring] = await tx
                .select({ resourceId: clusterMonitoring.resourceId })
                .from(clusterMonitoring)
                .where(eq(clusterMonitoring.clusterId, cluster.id))
                .limit(1);

            if (monitoring) {
                await tx
                    .update(resources)
                    .set({ settings: configuration, updatedAt: new Date() })
                    .where(eq(resources.id, monitoring.resourceId));
            }
        }

        const deployment = await createDeployment(tx, {
            clusterId: cluster.id,
            name: "InitializeCluster",
            jobId: `${cluster.id}:${requestedAt.toISOString()}`,
            configuration: cluster.configuration,
        });

        return {
            id: cluster.id,
            initializationStatus: "queued" as const,
            deploymentId: deployment.id,
        };
    });

    await queueClusterInitialization(result.id, requestedAt).catch(() => {});

    return result;
}

async function saveMonitoringSpec(
    tx: Pick<Database, "select" | "update">,
    clusterId: string,
    configuration: ClusterInitializationConfiguration,
    { access, spec, expectedSpec }: MonitoringEdit,
) {
    const [resource] = await tx
        .select({
            id: resources.id,
            projectId: resources.projectId,
            environmentId: resources.environmentId,
            draftSpec: resources.draftSpec,
        })
        .from(clusterMonitoring)
        .innerJoin(resources, eq(resources.id, clusterMonitoring.resourceId))
        .where(eq(clusterMonitoring.clusterId, clusterId))
        .for("update", { of: resources });

    if (!resource)
        throw new ORPCError("CONFLICT", {
            message: "Initialize monitoring before editing its Compose file.",
        });

    // Hidden values would be saved as the placeholders shown for them.
    assertSpecVisible(access, resource);

    if (resource.draftSpec !== expectedSpec)
        throw new ORPCError("CONFLICT", {
            message: "The Compose file changed. Reload it before saving or resetting it.",
        });

    if (spec !== null) {
        try {
            checkMonitoringTemplate(spec, configuration);
        } catch (error) {
            throw new ORPCError("BAD_REQUEST", {
                message: error instanceof Error ? error.message : "Invalid Compose file.",
                cause: error,
            });
        }
    }

    await tx
        .update(clusterMonitoring)
        .set({ customTemplate: spec })
        .where(eq(clusterMonitoring.clusterId, clusterId));
    await tx
        .update(resources)
        .set({ draftSpec: spec ?? MONITORING_TEMPLATE })
        .where(eq(resources.id, resource.id));
}
