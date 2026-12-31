import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { RESOLVED_DAYS } from "@clowder/db/resolved-problems";
import {
    kubernetesCredentials,
    latestProvisioningDeployments,
    setKubernetesClusterCheck,
} from "@clowder/db/clusters";
import {
    clusterMonitoring,
    clusters,
    deployments,
    kubernetesClusters,
    projects,
    resolvedProblems,
    resources,
    s3Buckets,
    sandboxes,
} from "@clowder/db/schema/index";
import {
    UcApiError,
    ucClient,
    unwrap,
    type ClusterDiagnostics,
    type SidecarColumns,
} from "@clowder/uncloud";
import { checkCluster } from "@clowder/kubernetes/check";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { renderComponents } from "@clowder/kubernetes/monitoring";
import { appSecret } from "@clowder/config/env";
import { decryptMonitoringPassword, encryptMonitoringPassword } from "@clowder/uncloud/secrets";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import * as v from "valibot";
import { clusterDiagnostics, kubernetesDiagnostics } from "@clowder/workflows/cluster-health";
import { queueClusterHealthCheck } from "@clowder/workflows/runtime";
import { audit } from "../../audit";
import { clusterUc, organizationProcedure, uncloudOnly } from "../..";
import { hasScope, scope } from "../../scopes";
import { pinnedAddress } from "../../git";
import { buildersRouter } from "./builders";
import { caddyRouter } from "./caddy";
import { deploymentsRouter } from "./deployments";
import { domainRouter, forgetDomain } from "./domain";
import { gatewaysRouter } from "./gateways";
import { checkAccess, isShippedAccount, namespacesInput, namespacesRouter } from "./namespaces";
import { initializationRouter, monitoringEditActions, monitoringRouter } from "./initialization";
import { inventoryRouter } from "./inventory";
import { machinesRouter } from "./machines";
import { metricsRouter } from "./metrics";
import { observabilityRouter } from "./observability";
import { provisioningRouter, provisioningStatus } from "./provisioning";
import { workloadsRouter } from "./workloads";
import { scrapeIntervalOf } from "@clowder/uncloud/scrape-interval";
import { storedMetricsOf } from "@clowder/uncloud/stored-metrics";

const clusterInput = v.object({
    clusterId: v.pipe(v.string(), v.uuid()),
});

const sidecarUrlInput = v.pipe(
    v.string(),
    v.trim(),
    v.maxLength(500),
    v.url("Enter a valid sidecar URL."),
    v.regex(/^https?:\/\//i, "The sidecar URL must start with http:// or https://."),
    v.check((value) => {
        // v.url already reports unparsable values.
        if (!URL.canParse(value)) return true;
        const { pathname, search, hash } = new URL(value);

        return pathname === "/" && !search && !hash;
    }, "The sidecar URL can't have a path, query or fragment."),
);

const sidecarDiagnosticsSchema = v.object({
    status: v.picklist(["healthy", "degraded"]),
    machines: v.array(v.looseObject({})),
    links: v.array(v.looseObject({})),
    issues: v.array(v.string()),
});

function describeSidecarError(error: Error, sidecarUrl: string | null) {
    if (error instanceof UcApiError) {
        if (error.status === 0) return error.message;

        if (error.status === 401 || error.status === 403)
            return "The sidecar rejected the token. Check that it matches the sidecar's SIDECAR_TOKEN.";

        if (error.status === 404)
            return "That URL didn't answer like a Clowder sidecar (404 Not Found).";

        return `Couldn't connect to the sidecar: ${error.message}`;
    }

    if (error.name === "TimeoutError") {
        const host = sidecarUrl && URL.canParse(sidecarUrl) ? new URL(sidecarUrl).host : null;

        return host
            ? `The sidecar at ${host} didn't answer in time.`
            : "The sidecar didn't answer in time.";
    }

    return `Couldn't connect to the sidecar: ${error.message}`;
}

/** Verifies the sidecar is reachable and accepts the token before saving cluster credentials. */
async function checkSidecar(
    sidecarUrl: string,
    sidecarToken: string,
    sidecarCertificate: string | null,
) {
    const uc = ucClient(sidecarUrl, {
        token: sidecarToken,
        certificate: sidecarCertificate,
    });

    const diagnostics = await unwrap(
        uc.GET("/api/v1/cluster/diagnostics", { signal: AbortSignal.timeout(15_000) }),
    ).catch((error: Error) => {
        throw new ORPCError("BAD_REQUEST", {
            message: describeSidecarError(error, sidecarUrl),
        });
    });

    if (!v.safeParse(sidecarDiagnosticsSchema, diagnostics).success) {
        throw new ORPCError("BAD_REQUEST", {
            message: "That URL didn't answer like a Clowder sidecar.",
        });
    }
}

const LIST_DIAGNOSTICS_TIMEOUT_MS = 4_000;

const LIST_DIAGNOSTICS_BUDGET_MS = 5_000;

const LIST_DIAGNOSTICS_TTL_MS = 15_000;

const LIST_DIAGNOSTICS_CONCURRENCY = 6;

const LIST_DIAGNOSTICS_CACHE_MAX = 500;

const listDiagnosticsCache = new Map<
    string,
    { value: ClusterDiagnostics | null; expiresAt: number }
>();

async function fetchClusterDiagnostics(cluster: SidecarColumns, timeoutMs = 10_000) {
    // Kubernetes clusters have no sidecar to diagnose.
    const uc = clusterUc(cluster);

    if (!uc) return { diagnostics: null, error: null };

    try {
        const diagnostics = await unwrap(
            uc.GET("/api/v1/cluster/diagnostics", { signal: AbortSignal.timeout(timeoutMs) }),
        );

        return { diagnostics, error: null };
    } catch (error) {
        return {
            diagnostics: null,
            error: describeSidecarError(
                error instanceof Error ? error : new Error("it didn't answer"),
                cluster.sidecarUrl,
            ),
        };
    }
}

async function getCachedListDiagnostics(
    clusterId: string,
    cluster: SidecarColumns,
    timeoutMs: number,
) {
    const now = Date.now();
    const cached = listDiagnosticsCache.get(clusterId);

    if (cached && cached.expiresAt > now) return cached.value;

    const { diagnostics } = await fetchClusterDiagnostics(cluster, timeoutMs);

    // Don't poison the cache with a null caused by a shortened remaining budget.
    if (diagnostics !== null || timeoutMs >= LIST_DIAGNOSTICS_TIMEOUT_MS) {
        if (listDiagnosticsCache.size >= LIST_DIAGNOSTICS_CACHE_MAX)
            listDiagnosticsCache.delete(listDiagnosticsCache.keys().next().value!);

        listDiagnosticsCache.set(clusterId, {
            value: diagnostics,
            expiresAt: Date.now() + LIST_DIAGNOSTICS_TTL_MS,
        });
    }

    return diagnostics;
}

/** A Kubernetes cluster's diagnostics, plus what its overview shows. */
async function kubernetesHealth(db: Database, clusterId: string, signal: AbortSignal) {
    const credentials = await kubernetesCredentials(db, clusterId);

    if (!credentials) return null;

    const { missing, version, distribution, capabilities, missingOptional, failed } =
        await checkCluster(kubernetesClient(credentials), signal, credentials.namespaces);

    await setKubernetesClusterCheck(db, clusterId, distribution, capabilities, failed, missing);

    return {
        diagnostics: kubernetesDiagnostics(missing),
        overview: {
            server: credentials.server,
            version,
            distribution,
            capabilities,
            missingOptional,
            namespaces: credentials.namespaces,
        },
    };
}

/**
 * Refuses a cluster URL with credentials, or whose host is or resolves to a loopback, link-local or
 * metadata address. Private networks stay allowed, like for Git hosts and S3 endpoints.
 */
async function assertClusterUrl(value: string, label: string) {
    const url = new URL(value);

    if (url.username || url.password)
        throw new ORPCError("BAD_REQUEST", {
            message: `The ${label} URL can't include credentials.`,
        });

    // shortcut: checked when the cluster is added, not per request, so a name that later resolves
    // elsewhere (DNS rebinding) isn't caught; pin the address in the clients to close it.
    await pinnedAddress(
        url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, ""),
        `The ${label} host`,
    ).catch((error) => {
        // A name that doesn't resolve from here (yet) reaches nothing; only blocked addresses are refused.
        if (error instanceof ORPCError && error.code === "BAD_GATEWAY") return;

        throw new ORPCError("BAD_REQUEST", {
            message: `${error.message}. Use the server's address on the network, not localhost or 127.0.0.1.`,
        });
    });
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
    ...namespacesRouter,
    ...workloadsRouter,
    ...inventoryRouter,
    ...provisioningRouter,
    ...machinesRouter,
    ...buildersRouter,
    /** Clusters whose last check found a problem, for the sidebar's notifications. */
    listUnhealthyClusters: organizationProcedure
        .meta(scope("clusters", "read"))
        .handler(async ({ context: { db, organizationId } }) => {
            const rows = await db
                .select({ id: clusters.id, name: clusters.name, health: clusters.health })
                .from(clusters)
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        sql`${clusters.health}->>'problem' is not null`,
                    ),
                )
                .orderBy(asc(clusters.createdAt));

            return rows.flatMap(({ id, name, health }) =>
                health?.problem ? [{ id, name, ...health, problem: health.problem }] : [],
            );
        }),

    // Problems of whole clusters that are over, newest first.
    listResolvedProblems: organizationProcedure
        .meta(scope("clusters", "read"))
        .handler(({ context: { db, organizationId } }) =>
            db
                .select({
                    id: resolvedProblems.id,
                    clusterId: clusters.id,
                    name: clusters.name,
                    problem: resolvedProblems.problem,
                    issues: resolvedProblems.issues,
                    startedAt: resolvedProblems.startedAt,
                    resolvedAt: resolvedProblems.resolvedAt,
                })
                .from(resolvedProblems)
                .innerJoin(clusters, eq(clusters.id, resolvedProblems.clusterId))
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        isNull(resolvedProblems.resourceId),
                        sql`${resolvedProblems.resolvedAt} > now() - make_interval(days => ${RESOLVED_DAYS})`,
                    ),
                )
                .orderBy(desc(resolvedProblems.resolvedAt))
                .limit(50),
        ),

    listClusters: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(
            v.optional(
                v.object({
                    q: v.optional(v.pipe(v.string(), v.maxLength(200))),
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
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const limit = input?.limit ?? 25;
            const offset = input?.offset ?? 0;
            const q = input?.q;
            const includeDiagnostics = input?.includeDiagnostics !== false;

            const pattern = q ? `%${q.replace(/([%_\\])/g, "\\$1")}%` : null;

            const conditions = and(
                eq(clusters.organizationId, organizationId),
                pattern ? ilike(clusters.name, pattern) : undefined,
                input?.includeSettingUp === false ? isNull(clusters.provisioning) : undefined,
            );

            const baseColumns = {
                id: clusters.id,
                name: clusters.name,
                organizationId: clusters.organizationId,
                kind: clusters.kind,
                distribution: kubernetesClusters.distribution,
                capabilities: kubernetesClusters.capabilities,
                initializedAt: clusters.initializedAt,
                createdAt: clusters.createdAt,
                updatedAt: clusters.updatedAt,
                provisioning: clusters.provisioning,
                projectCount: sql<number>`count(${projects.id}) filter (where ${projects.isInternal} is not true)::int`,
            };

            // Connection credentials must never be included in the browser response, and
            // `sidecarToken` is only selected (and decrypted) when diagnostics are requested.
            const items = includeDiagnostics
                ? await db
                      .select({
                          ...baseColumns,
                          sidecarUrl: clusters.sidecarUrl,
                          sidecarToken: clusters.sidecarToken,
                          sidecarCertificate: clusters.sidecarCertificate,
                      })
                      .from(clusters)
                      .leftJoin(projects, eq(projects.clusterId, clusters.id))
                      .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
                      .where(conditions)
                      // The primary keys determine every other column.
                      .groupBy(clusters.id, kubernetesClusters.clusterId)
                      .orderBy(asc(clusters.createdAt))
                      .limit(limit)
                      .offset(offset)
                : (
                      await db
                          .select(baseColumns)
                          .from(clusters)
                          .leftJoin(projects, eq(projects.clusterId, clusters.id))
                          .leftJoin(
                              kubernetesClusters,
                              eq(kubernetesClusters.clusterId, clusters.id),
                          )
                          .where(conditions)
                          // The primary keys determine every other column.
                          .groupBy(clusters.id, kubernetesClusters.clusterId)
                          .orderBy(asc(clusters.createdAt))
                          .limit(limit)
                          .offset(offset)
                  ).map((item) => ({
                      ...item,
                      sidecarUrl: null,
                      sidecarToken: null,
                      sidecarCertificate: null,
                  }));

            const attempts = await latestProvisioningDeployments(
                db,
                items.flatMap((item) => (item.provisioning ? [item.id] : [])),
            );

            const [row] = await db
                .select({ count: sql<number>`count(*)::int` })
                .from(clusters)
                .where(conditions);

            const diagnosticsById = new Map<string, ClusterDiagnostics | null>();

            if (includeDiagnostics) {
                const now = Date.now();
                const toCheck: typeof items = [];

                for (const item of items) {
                    if (item.provisioning) continue;

                    const cached = listDiagnosticsCache.get(item.id);

                    if (cached && cached.expiresAt > now)
                        diagnosticsById.set(item.id, cached.value);
                    else toCheck.push(item);
                }

                const deadline = Date.now() + LIST_DIAGNOSTICS_BUDGET_MS;
                let nextIndex = 0;

                const worker = async () => {
                    while (nextIndex < toCheck.length) {
                        const remaining = deadline - Date.now();

                        if (remaining <= 0) break;

                        const item = toCheck[nextIndex++]!;
                        const timeoutMs = Math.min(LIST_DIAGNOSTICS_TIMEOUT_MS, remaining);

                        const diagnostics = await getCachedListDiagnostics(
                            item.id,
                            {
                                sidecarUrl: item.sidecarUrl,
                                sidecarToken: item.sidecarToken,
                                sidecarCertificate: item.sidecarCertificate,
                            },
                            timeoutMs,
                        );

                        diagnosticsById.set(item.id, diagnostics);
                    }
                };

                await Promise.all(
                    Array.from(
                        { length: Math.min(LIST_DIAGNOSTICS_CONCURRENCY, toCheck.length) },
                        worker,
                    ),
                );
            }

            const itemsWithDiagnostics = items.map(
                ({
                    sidecarUrl: _sidecarUrl,
                    sidecarToken: _sidecarToken,
                    sidecarCertificate: _sidecarCertificate,
                    provisioning,
                    ...item
                }) => {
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

                    return {
                        ...item,
                        setup,
                        canInitialize: hasScope(access.grants, {
                            domain: "clusters",
                            action: "write",
                        }),
                        diagnostics: diagnosticsById.get(item.id) ?? null,
                    };
                },
            );

            return {
                items: itemsWithDiagnostics,
                total: row?.count ?? 0,
            };
        }),

    getCluster: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(clusterInput)
        .handler(async ({ context: { db, organizationId, access }, input }) => {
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
                    caddyResourceId: clusters.caddyResourceId,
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
            const sidecarCheck =
                provisioning || item.kind === "kubernetes"
                    ? null
                    : await fetchClusterDiagnostics({
                          sidecarUrl,
                          sidecarToken,
                          sidecarCertificate,
                      });

            const diagnostics = provisioning
                ? null
                : item.kind === "kubernetes"
                  ? (kubernetes?.diagnostics ?? null)
                  : (sidecarCheck?.diagnostics ?? null);

            const [internalProject] = await db
                .select({
                    id: projects.id,
                    monitoringResourceId: clusterMonitoring.resourceId,
                    monitoringEdited: sql<boolean>`${clusterMonitoring.customTemplate} is not null`,
                })
                .from(projects)
                .leftJoin(clusterMonitoring, eq(clusterMonitoring.projectId, projects.id))
                .where(and(eq(projects.clusterId, cluster.id), sql`${projects.isInternal} is true`))
                .limit(1);

            return {
                ...item,
                sidecarUrl: item.kind === "uncloud" ? sidecarUrl : null,
                settingUp: provisioning !== null,
                retentionDays: initializationConfiguration?.retentionDays ?? null,
                scrapeIntervalSeconds: initializationConfiguration
                    ? scrapeIntervalOf(initializationConfiguration)
                    : null,
                storedMetrics: initializationConfiguration
                    ? storedMetricsOf(initializationConfiguration)
                    : null,
                diagnostics,
                diagnosticsError: sidecarCheck?.error ?? null,
                kubernetes: kubernetes?.overview ?? null,
                canInitialize: hasScope(access.grants, { domain: "clusters", action: "write" }),
                canEditMonitoring:
                    hasScope(access.grants, { domain: "clusters", action: "write" }) &&
                    monitoringEditActions.every((action) =>
                        hasScope(access.grants, {
                            domain: "resources",
                            action,
                            orgWideOnly: true,
                        }),
                    ),
                internalProjectId: internalProject?.id ?? null,
                monitoringResourceId: internalProject?.monitoringResourceId ?? null,
                monitoringEdited: internalProject?.monitoringEdited ?? false,
            };
        }),

    createCluster: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.create", "cluster"))
        .input(
            v.object({
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                sidecarUrl: sidecarUrlInput,
                sidecarToken: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500)),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            await assertClusterUrl(input.sidecarUrl, "sidecar");
            await checkSidecar(input.sidecarUrl, input.sidecarToken, null);

            const [cluster] = await db
                .insert(clusters)
                .values({
                    id: randomUUID(),
                    name: input.name.trim(),
                    sidecarUrl: input.sidecarUrl.trim(),
                    sidecarToken: input.sidecarToken.trim(),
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

    updateSidecar: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.update_sidecar", "cluster"))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                sidecarUrl: sidecarUrlInput,
                // Omit or leave blank to keep the existing token. A new URL needs one.
                sidecarToken: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({
                    id: clusters.id,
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

            if (cluster.kind !== "uncloud") throw uncloudOnly();

            if (cluster.provisioning !== null)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "This cluster is still being set up.",
                });

            const sameUrl =
                cluster.sidecarUrl !== null &&
                cluster.sidecarUrl.replace(/\/+$/u, "") === input.sidecarUrl.replace(/\/+$/u, "");

            // The saved token is root on the cluster: it's never sent anywhere else.
            if (!sameUrl && !input.sidecarToken)
                throw new ORPCError("BAD_REQUEST", {
                    message: "Re-enter the token when changing the sidecar URL.",
                });

            await assertClusterUrl(input.sidecarUrl, "sidecar");

            const nextToken = input.sidecarToken || cluster.sidecarToken;

            if (!nextToken)
                throw new ORPCError("BAD_REQUEST", { message: "Enter a sidecar token." });

            // A pinned self-signed cert belongs to the host Clowder provisioned; drop it if the URL changed.
            const nextCertificate = sameUrl ? cluster.sidecarCertificate : null;

            await checkSidecar(input.sidecarUrl, nextToken, nextCertificate);

            const [updated] = await db
                .update(clusters)
                .set({
                    sidecarUrl: input.sidecarUrl,
                    sidecarToken: nextToken,
                    sidecarCertificate: nextCertificate,
                    updatedAt: new Date(),
                })
                .where(
                    and(eq(clusters.id, cluster.id), eq(clusters.organizationId, organizationId)),
                )
                .returning({
                    id: clusters.id,
                    sidecarUrl: clusters.sidecarUrl,
                    updatedAt: clusters.updatedAt,
                });

            listDiagnosticsCache.delete(cluster.id);
            await forgetDomain(cluster.id);

            return updated!;
        }),

    createKubernetesCluster: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.create", "cluster"))
        .input(
            v.object({
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                server: v.pipe(
                    v.string(),
                    v.trim(),
                    v.maxLength(500),
                    v.url("Enter a valid API server URL."),
                    v.regex(/^https:\/\//i, "The API server URL must start with https://."),
                    v.check((value) => {
                        if (!URL.canParse(value)) return true;
                        const { search, hash } = new URL(value);

                        return !search && !hash;
                    }, "The API server URL can't have a query or fragment."),
                ),
                /** PEM CA bundle of the API server; omitted when a public CA signed it. */
                certificate: v.optional(
                    v.pipe(
                        v.string(),
                        v.trim(),
                        v.maxLength(65_536),
                        v.check((value) => {
                            if (!value) return true;

                            try {
                                new X509Certificate(value);

                                return true;
                            } catch {
                                return false;
                            }
                        }, "Enter a valid PEM certificate."),
                    ),
                ),
                token: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(8192)),
                /** The only namespaces Clowder may use, which must exist; all when left out. */
                namespaces: v.optional(namespacesInput),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            await assertClusterUrl(input.server, "API server");

            const namespaces = input.namespaces ?? null;

            const credentials = {
                server: input.server,
                token: input.token,
                certificate: input.certificate || null,
            };

            if (namespaces && !isShippedAccount(input.token))
                throw new ORPCError("BAD_REQUEST", {
                    message:
                        "Use the token the command prints: the commands that change the namespaces later are for its ServiceAccount.",
                });

            const check = await checkAccess(kubernetesClient(credentials), namespaces);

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
                    namespaces,
                });

                return row!;
            });

            return {
                ...cluster,
                projectCount: 0,
                distribution: check.distribution,
                version: check.version,
                capabilities: check.capabilities,
                namespaces,
            };
        }),

    /** Clowder's monitoring components for a Kubernetes cluster, rendered with its GreptimeDB password. */
    getMonitoringComponents: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.reveal_monitoring", "cluster"))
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
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.delete", "cluster"))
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
                            inArray(deployments.name, [
                                "ProvisionCluster",
                                "AddMachine",
                                "UpdateUncloud",
                            ]),
                            inArray(deployments.status, ["queued", "running"]),
                        ),
                    )
                    .limit(1);

                if (job)
                    throw new ORPCError("CONFLICT", {
                        message:
                            job.name === "ProvisionCluster"
                                ? "Wait for the cluster's setup to finish or fail before deleting it."
                                : "Wait for the machine being added or updated to finish or fail before deleting the cluster.",
                    });

                if (["queued", "running", "retrying"].includes(cluster.initializationStatus)) {
                    throw new ORPCError("CONFLICT", {
                        message:
                            "Wait for the monitoring setup to finish before deleting the cluster.",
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
                        message:
                            "Delete the S3 buckets in this cluster's projects and its backup buckets first.",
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
                listDiagnosticsCache.delete(cluster.id);

                return { id: cluster.id };
            }),
        ),
    // Queues the HealthCheck job for this cluster only; it otherwise runs hourly for every cluster.
    runHealthCheck: organizationProcedure
        .meta(scope("clusters", "read"))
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
        .meta(scope("clusters", "read"))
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

            // An unreachable cluster reports no diagnostics, and the page shows it as unknown.
            return clusterDiagnostics(db, { id: input.clusterId, ...cluster }, signal);
        }),
};
