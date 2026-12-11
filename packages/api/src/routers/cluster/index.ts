import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import {
    kubernetesCredentials,
    latestProvisioningDeployments,
    setKubernetesClusterCheck,
} from "@clowder/db/clusters";
import {
    clusters,
    deployments,
    kubernetesClusters,
    projects,
    resources,
    s3Buckets,
    sandboxes,
} from "@clowder/db/schema/index";
import { unwrap, type ClusterDiagnostics, type SidecarColumns } from "@clowder/uncloud";
import { checkCluster } from "@clowder/kubernetes/check";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { renderComponents } from "@clowder/kubernetes/monitoring";
import { appSecret } from "@clowder/config/env";
import { decryptMonitoringPassword, encryptMonitoringPassword } from "@clowder/uncloud/secrets";
import { and, asc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import * as v from "valibot";
import { queueClusterHealthCheck } from "@clowder/workflows/runtime";
import { clusterUc, organizationProcedure, uncloudClient } from "../..";
import { buildersRouter } from "./builders";
import { caddyRouter } from "./caddy";
import { deploymentsRouter } from "./deployments";
import { domainRouter } from "./domain";
import { gatewaysRouter } from "./gateways";
import { initializationRouter, monitoringRouter } from "./initialization";
import { machinesRouter } from "./machines";
import { metricsRouter } from "./metrics";
import { observabilityRouter } from "./observability";
import { provisioningRouter, provisioningStatus } from "./provisioning";
import { scrapeIntervalOf } from "@clowder/uncloud/scrape-interval";

const clusterInput = v.object({
    clusterId: v.pipe(v.string(), v.uuid()),
});

async function getClusterDiagnostics(cluster: SidecarColumns) {
    // Kubernetes clusters have no sidecar to diagnose.
    const uc = clusterUc(cluster);

    if (!uc) return null;

    try {
        return await unwrap(
            uc.GET("/api/v1/cluster/diagnostics", { signal: AbortSignal.timeout(10_000) }),
        );
    } catch {
        return null;
    }
}

/** A Kubernetes cluster's health in the sidecar's diagnostics shape: degraded while the token lacks access. */
function kubernetesDiagnostics(missing: string[]): ClusterDiagnostics {
    return {
        status: missing.length ? "degraded" : "healthy",
        issues: missing.map((access) => `The token can't ${access}.`),
        links: [],
        machines: [],
        versionDrift: false,
    };
}

/** A Kubernetes cluster's diagnostics, plus what its overview shows. */
async function kubernetesHealth(db: Database, clusterId: string, signal: AbortSignal) {
    const credentials = await kubernetesCredentials(db, clusterId);

    if (!credentials) return null;

    const { missing, version, distribution, capabilities, missingOptional, failed } =
        await checkCluster(kubernetesClient(credentials), signal);

    await setKubernetesClusterCheck(db, clusterId, distribution, capabilities, failed, missing);

    return {
        diagnostics: kubernetesDiagnostics(missing),
        overview: {
            server: credentials.server,
            version,
            distribution,
            capabilities,
            missingOptional,
        },
    };
}

export const clusterRouter = {
    ...initializationRouter,
    ...deploymentsRouter,
    ...monitoringRouter,
    ...metricsRouter,
    ...observabilityRouter,
    ...caddyRouter,
    ...domainRouter,
    ...gatewaysRouter,
    ...provisioningRouter,
    ...machinesRouter,
    ...buildersRouter,
    listClusters: organizationProcedure
        .input(
            v.optional(
                v.object({
                    q: v.optional(v.string()),
                    includeDiagnostics: v.optional(v.boolean(), true),
                    // Pickers leave out clusters that can't be used until their setup finishes.
                    includeSettingUp: v.optional(v.boolean(), true),
                    limit: v.optional(
                        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
                    ),
                    offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
                }),
            ),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const limit = input?.limit ?? 25;
            const offset = input?.offset ?? 0;
            const q = input?.q;

            const pattern = q ? `%${q.replace(/([%_])/g, "\\$1")}%` : null;

            const conditions = and(
                eq(clusters.organizationId, organizationId),
                pattern ? ilike(clusters.name, pattern) : undefined,
                input?.includeSettingUp === false ? isNull(clusters.provisioning) : undefined,
            );

            // Connection credentials must never be included in the browser response.
            const items = await db
                .select({
                    id: clusters.id,
                    name: clusters.name,
                    organizationId: clusters.organizationId,
                    kind: clusters.kind,
                    distribution: kubernetesClusters.distribution,
                    capabilities: kubernetesClusters.capabilities,
                    initializedAt: clusters.initializedAt,
                    createdAt: clusters.createdAt,
                    updatedAt: clusters.updatedAt,
                    sidecarUrl: clusters.sidecarUrl,
                    sidecarToken: clusters.sidecarToken,
                    sidecarCertificate: clusters.sidecarCertificate,
                    provisioning: clusters.provisioning,
                    projectCount: sql<number>`count(${projects.id}) filter (where ${projects.isInternal} is not true)::int`,
                })
                .from(clusters)
                .leftJoin(projects, eq(projects.clusterId, clusters.id))
                .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
                .where(conditions)
                // The primary keys determine every other column.
                .groupBy(clusters.id, kubernetesClusters.clusterId)
                .orderBy(asc(clusters.createdAt))
                .limit(limit)
                .offset(offset);

            const attempts = await latestProvisioningDeployments(
                db,
                items.flatMap((item) => (item.provisioning ? [item.id] : [])),
            );

            const [row] = await db
                .select({ count: sql<number>`count(*)::int` })
                .from(clusters)
                .where(conditions);

            const itemsWithDiagnostics = await Promise.all(
                items.map(
                    async ({
                        sidecarUrl,
                        sidecarToken,
                        sidecarCertificate,
                        provisioning,
                        ...item
                    }) => {
                        // A cluster still being set up has no sidecar to ask yet.
                        const diagnostics =
                            input?.includeDiagnostics === false || provisioning
                                ? null
                                : await getClusterDiagnostics({
                                      sidecarUrl,
                                      sidecarToken,
                                      sidecarCertificate,
                                  });

                        const setup = provisioning
                            ? {
                                  host: provisioning.host,
                                  status: provisioningStatus(
                                      provisioning,
                                      attempts.get(item.id)?.status,
                                  ),
                                  deploymentId: attempts.get(item.id)?.id ?? null,
                              }
                            : null;

                        return { ...item, setup, diagnostics };
                    },
                ),
            );

            return {
                items: itemsWithDiagnostics,
                total: row?.count ?? 0,
            };
        }),

    getCluster: organizationProcedure
        .input(clusterInput)
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({
                    id: clusters.id,
                    name: clusters.name,
                    organizationId: clusters.organizationId,
                    kind: clusters.kind,
                    initializedAt: clusters.initializedAt,
                    initializationStatus: clusters.initializationStatus,
                    initializationError: clusters.initializationError,
                    initializationConfiguration: clusters.initializationConfiguration,
                    createdAt: clusters.createdAt,
                    updatedAt: clusters.updatedAt,
                    sidecarUrl: clusters.sidecarUrl,
                    sidecarToken: clusters.sidecarToken,
                    sidecarCertificate: clusters.sidecarCertificate,
                    provisioning: clusters.provisioning,
                    projectCount: sql<number>`count(${projects.id}) filter (where ${projects.isInternal} is not true)::int`,
                })
                .from(clusters)
                .leftJoin(projects, eq(projects.clusterId, clusters.id))
                .where(
                    and(
                        eq(clusters.id, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                // The primary key determines every other cluster column.
                .groupBy(clusters.id)
                .limit(1);

            if (!cluster) {
                throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });
            }

            const {
                sidecarUrl,
                sidecarToken,
                sidecarCertificate,
                provisioning,
                initializationConfiguration,
                ...item
            } = cluster;

            const kubernetes =
                item.kind === "kubernetes"
                    ? await kubernetesHealth(db, cluster.id, AbortSignal.timeout(10_000)).catch(
                          () => null,
                      )
                    : null;

            // A cluster still being set up has no sidecar to ask yet.
            const diagnostics = provisioning
                ? null
                : item.kind === "kubernetes"
                  ? (kubernetes?.diagnostics ?? null)
                  : await getClusterDiagnostics({ sidecarUrl, sidecarToken, sidecarCertificate });

            const [internalProject] = await db
                .select({ id: projects.id })
                .from(projects)
                .where(and(eq(projects.clusterId, cluster.id), sql`${projects.isInternal} is true`))
                .limit(1);

            return {
                ...item,
                settingUp: provisioning !== null,
                retentionDays: initializationConfiguration?.retentionDays ?? null,
                scrapeIntervalSeconds: initializationConfiguration
                    ? scrapeIntervalOf(initializationConfiguration)
                    : null,
                diagnostics,
                kubernetes: kubernetes?.overview ?? null,
                // shortcut: always true since roles were removed; drop it once the cluster page stops reading it.
                canInitialize: true,
                internalProjectId: internalProject?.id ?? null,
            };
        }),

    createCluster: organizationProcedure
        .input(
            v.object({
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                sidecarUrl: v.pipe(
                    v.string(),
                    v.trim(),
                    v.maxLength(500),
                    v.url("Enter a valid sidecar URL."),
                    v.regex(
                        /^https?:\/\//i,
                        "The sidecar URL must start with http:// or https://.",
                    ),
                ),
                sidecarToken: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500)),
                greptimeUrl: v.optional(
                    v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500)),
                ),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .insert(clusters)
                .values({
                    id: randomUUID(),
                    name: input.name.trim(),
                    sidecarUrl: input.sidecarUrl.trim(),
                    sidecarToken: input.sidecarToken.trim(),
                    greptimeUrl: input.greptimeUrl?.trim() ? input.greptimeUrl.trim() : null,
                    organizationId,
                })
                .returning({
                    id: clusters.id,
                    name: clusters.name,
                    organizationId: clusters.organizationId,
                    initializedAt: clusters.initializedAt,
                    createdAt: clusters.createdAt,
                    updatedAt: clusters.updatedAt,
                });

            return { ...cluster, projectCount: 0 };
        }),

    createKubernetesCluster: organizationProcedure
        .input(
            v.object({
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                server: v.pipe(
                    v.string(),
                    v.trim(),
                    v.maxLength(500),
                    v.url("Enter a valid API server URL."),
                    v.regex(/^https:\/\//i, "The API server URL must start with https://."),
                ),
                /** PEM CA bundle of the API server; omitted when a public CA signed it. */
                certificate: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(65_536))),
                token: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(8192)),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const credentials = {
                server: input.server,
                token: input.token,
                certificate: input.certificate || null,
            };

            const check = await checkCluster(
                kubernetesClient(credentials),
                AbortSignal.timeout(15_000),
            ).catch((error) => {
                const reason = error instanceof Error ? error.message : "it didn't answer";

                throw new ORPCError("BAD_REQUEST", {
                    message: `Couldn't connect to the API server: ${reason}`,
                });
            });

            if (check.missing.length)
                throw new ORPCError("BAD_REQUEST", {
                    message: `The token can't ${check.missing.join(", ")}. Apply Clowder's ServiceAccount and use its token.`,
                });

            const id = randomUUID();

            const cluster = await db.transaction(async (tx) => {
                const [row] = await tx
                    .insert(clusters)
                    .values({ id, name: input.name, kind: "kubernetes", organizationId })
                    .returning({
                        id: clusters.id,
                        name: clusters.name,
                        kind: clusters.kind,
                        organizationId: clusters.organizationId,
                        initializedAt: clusters.initializedAt,
                        createdAt: clusters.createdAt,
                        updatedAt: clusters.updatedAt,
                    });

                await tx.insert(kubernetesClusters).values({
                    clusterId: id,
                    ...credentials,
                    distribution: check.distribution,
                    capabilities: check.capabilities,
                });

                return row!;
            });

            return {
                ...cluster,
                projectCount: 0,
                distribution: check.distribution,
                version: check.version,
                capabilities: check.capabilities,
            };
        }),

    /** Clowder's monitoring components for a Kubernetes cluster, rendered with its GreptimeDB password. */
    getMonitoringComponents: organizationProcedure
        .input(clusterInput)
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({ kind: clusters.kind })
                .from(clusters)
                .where(
                    and(
                        eq(clusters.id, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                );

            if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            if (cluster.kind !== "kubernetes")
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "Uncloud clusters set up monitoring from their own page.",
                });

            const generated = encryptMonitoringPassword(
                randomBytes(32).toString("hex"),
                appSecret(),
                input.clusterId,
            );

            // The first render picks the password; every later one shows the same.
            const [row] = await db
                .update(kubernetesClusters)
                .set({
                    monitoringPassword: sql`coalesce(${kubernetesClusters.monitoringPassword}, ${generated})`,
                })
                .where(eq(kubernetesClusters.clusterId, input.clusterId))
                .returning({ password: kubernetesClusters.monitoringPassword });

            if (!row?.password) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            return renderComponents(
                input.clusterId,
                decryptMonitoringPassword(row.password, appSecret(), input.clusterId),
            );
        }),

    deleteCluster: organizationProcedure
        .input(clusterInput)
        .handler(async ({ context: { db, organizationId }, input }) =>
            // The row lock makes starting setup or initialization wait until this delete is done.
            db.transaction(async (tx) => {
                const [cluster] = await tx
                    .select({
                        id: clusters.id,
                        initializationStatus: clusters.initializationStatus,
                    })
                    .from(clusters)
                    .where(
                        and(
                            eq(clusters.id, input.clusterId),
                            eq(clusters.organizationId, organizationId),
                        ),
                    )
                    .for("update");

                if (!cluster) {
                    throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });
                }

                const [job] = await tx
                    .select({ name: deployments.name })
                    .from(deployments)
                    .where(
                        and(
                            eq(deployments.clusterId, cluster.id),
                            inArray(deployments.name, ["ProvisionCluster", "AddMachine"]),
                            inArray(deployments.status, ["queued", "running"]),
                        ),
                    )
                    .limit(1);

                if (job)
                    throw new ORPCError("CONFLICT", {
                        message:
                            job.name === "AddMachine"
                                ? "Wait for the machine being added to join or fail before deleting the cluster."
                                : "Wait for the cluster's setup to finish or fail before deleting it.",
                    });

                if (["queued", "running", "retrying"].includes(cluster.initializationStatus)) {
                    throw new ORPCError("CONFLICT", {
                        message:
                            "Wait for cluster initialization to finish before deleting this connection.",
                    });
                }

                const [bucket] = await tx
                    .select({ resourceId: s3Buckets.resourceId })
                    .from(s3Buckets)
                    .innerJoin(resources, eq(s3Buckets.resourceId, resources.id))
                    .innerJoin(projects, eq(resources.projectId, projects.id))
                    .where(eq(projects.clusterId, cluster.id))
                    .limit(1);

                // Cascading would drop bucket rows and leave their provider keys unrevoked.
                if (bucket) {
                    throw new ORPCError("CONFLICT", {
                        message: "Delete the S3 buckets in this cluster's projects first.",
                    });
                }

                const [sandbox] = await tx
                    .select({ resourceId: sandboxes.resourceId })
                    .from(sandboxes)
                    .innerJoin(resources, eq(resources.id, sandboxes.resourceId))
                    .innerJoin(projects, eq(projects.id, resources.projectId))
                    .where(
                        or(eq(sandboxes.clusterId, cluster.id), eq(projects.clusterId, cluster.id)),
                    )
                    .limit(1);

                // Cascading would drop the rows and leave their VMs running. A sandbox can run
                // on another cluster than its project's, and deleting either would orphan it.
                if (sandbox)
                    throw new ORPCError("CONFLICT", {
                        message: "Destroy the sandboxes on this cluster first.",
                    });

                await tx.delete(clusters).where(eq(clusters.id, cluster.id));

                return { id: cluster.id };
            }),
        ),
    // Queues the HealthCheck job for this cluster only; it otherwise runs hourly for every cluster.
    runHealthCheck: organizationProcedure
        .input(clusterInput)
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({ id: clusters.id })
                .from(clusters)
                .where(
                    and(
                        eq(clusters.id, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            await queueClusterHealthCheck(cluster.id);

            return { queued: true };
        }),
    healthz: organizationProcedure
        .input(clusterInput)
        .handler(async ({ context: { db, organizationId }, input, signal }) => {
            const [cluster] = await db
                .select({
                    kind: clusters.kind,
                    sidecarUrl: clusters.sidecarUrl,
                    sidecarToken: clusters.sidecarToken,
                    sidecarCertificate: clusters.sidecarCertificate,
                    provisioning: clusters.provisioning,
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

            // Its sidecar doesn't exist until setup finishes.
            if (cluster.provisioning)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "This cluster is still being set up.",
                });

            const timeout = AbortSignal.any([
                ...(signal ? [signal] : []),
                AbortSignal.timeout(10_000),
            ]);

            try {
                // The cluster lists ask every minute, so only whether the API server takes the
                // token. The full check's ~60 access reviews run on the cluster's page and in the
                // worker's health check, which store the access the token lacks.
                if (cluster.kind === "kubernetes") {
                    const credentials = await kubernetesCredentials(db, input.clusterId);

                    if (!credentials) return null;

                    await kubernetesClient(credentials).send("GET", "/version", {
                        signal: timeout,
                    });

                    const [stored] = await db
                        .select({ missing: kubernetesClusters.missingAccess })
                        .from(kubernetesClusters)
                        .where(eq(kubernetesClusters.clusterId, input.clusterId));

                    return kubernetesDiagnostics(stored?.missing ?? []);
                }

                return await unwrap(
                    uncloudClient(cluster).GET("/api/v1/cluster/diagnostics", { signal: timeout }),
                );
            } catch (error) {
                if (signal?.aborted) throw error;

                // An unreachable sidecar is a cluster state, not a server error; like the
                // cluster list, report no diagnostics and let the page show it as unknown.
                return null;
            }
        }),
};
