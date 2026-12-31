import { newestDeploymentFirst } from "@clowder/db/deployments";
import { appSecret } from "@clowder/config/env";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { loadMemberGrants } from "@clowder/db/member-grants";
import {
    clusterMonitoring,
    clusters,
    deployments,
    kubernetesClusters,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import {
    sidecarFetch,
    hasSidecar,
    ucClient,
    UcApiError,
    unwrap,
    type LogEvent,
    type Service,
} from "@clowder/uncloud";
import {
    sql as greptimeSql,
    GreptimeResponseTooLargeError,
    sidecarTransport,
    type GreptimeTransport,
} from "@clowder/uncloud/greptime";
import {
    ALLOY_SERVICE,
    GREPTIME_SERVICE,
    MONITORING_DATABASE,
} from "@clowder/uncloud/monitoring-compose";
import { canReadSecrets } from "../../secrets";
import { decryptMonitoringPassword } from "@clowder/uncloud/secrets";
import { and, desc, DrizzleQueryError, eq, sql } from "drizzle-orm";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import * as v from "valibot";
import {
    capabilityMissing,
    organizationProcedure,
    requireAuth,
    resourceReadMiddleware,
} from "../..";
import { accessFor, canAccessEnvironment, scope } from "../../scopes";
import { formatComposeFile, resourceComposePrefix } from "@clowder/uncloud/compose";
import { bounded } from "@clowder/uncloud/initialize-cluster";
import { clusterReservedServices, deployedServiceNames } from "@clowder/uncloud/stale-services";
import { greptimeProxy } from "@clowder/kubernetes/monitoring";
import { describePod, resourcePods, workloadOf } from "@clowder/kubernetes/pods";
import { cancellableStream, recheckAccess } from "../../stream";
import { isLiveSession } from "../../grants";
import type { Context } from "../../context";
import {
    kubernetesLogEvents,
    kubernetesLogServices,
    kubernetesLogTarget,
} from "../../resources/kubernetes-logs";

export type ResourceLog = {
    timestamp: string;
    serviceId: string;
    serviceName: string;
    message: string;
    machine: string | null;
    container: string | null;
    stream: string | null;
};

export type ResourceLogCursor = string;

export type ResourceLogEvent =
    | {
          type: "services";
          services: { id: string; name: string }[];
          historyAvailable: boolean;
          retentionDays: number | null;
      }
    | { type: "logs"; logs: ResourceLog[] }
    | { type: "reset"; serviceId: string; replacement?: { id: string; name: string } }
    | {
          type: "status";
          serviceId: string;
          state: "connected" | "reconnecting" | "error";
          message?: string;
      };

type LogService = Service;

type LogCluster = {
    id: string;
    sidecarUrl: string;
    sidecarToken: string;
    sidecarCertificate: string | null;
};

const scopeInput = {
    projectId: v.pipe(v.string(), v.uuid()),
    resourceId: v.pipe(v.string(), v.uuid()),
};

const identifier = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/u));

const serviceIdsInput = v.pipe(
    v.array(identifier),
    v.minLength(1),
    v.maxLength(20),
    v.check((ids) => new Set(ids).size === ids.length),
);

const selectionInput = { ...scopeInput, serviceIds: serviceIdsInput };

/** False for dates Date.parse would roll over, like 2024-02-30. */
function isCalendarDate(value: string) {
    const date = value.slice(0, 10);
    const day = new Date(`${date}T00:00:00Z`);

    // Valibot runs this even after the regex fails, so garbage must return false, not throw.
    return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date);
}

/** RFC 3339 with seconds and a `Z` or `±hh:mm` offset. */
const timestamp = v.pipe(
    v.string(),
    v.maxLength(40),
    v.regex(
        /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u,
    ),
    v.check(isCalendarDate),
);

const cursorSchema = v.object({
    scope: v.string(),
    timestamp,
    offset: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(Number.MAX_SAFE_INTEGER)),
});

const optionalLabel = v.nullish(v.pipe(v.string(), v.maxLength(1024)));

const nullableLabel = v.nullable(v.pipe(v.string(), v.maxLength(1024)));

const logMessage = v.pipe(
    v.string(),
    v.maxLength(32 * 1024),
    v.check((message) => Buffer.byteLength(message) <= 32 * 1024),
);

const liveEvent = v.object({
    timestamp,
    message: v.optional(logMessage),
    error: v.optional(v.string()),
    stream: v.picklist(["stdout", "stderr", "heartbeat", "unknown"]),
    metadata: v.optional(
        v.object({
            serviceId: optionalLabel,
            machineId: optionalLabel,
            containerId: optionalLabel,
        }),
    ),
});

const historicalRow = v.tuple([
    v.pipe(v.string(), v.maxLength(40)),
    identifier,
    logMessage,
    nullableLabel,
    nullableLabel,
    nullableLabel,
]);

const REQUEST_TIMEOUT_MS = 20_000;

function canonicalTime(value: string) {
    const fraction = /\.(\d+)/u.exec(value)?.[1] ?? "";

    if (fraction.length > 9)
        throw new ORPCError("BAD_REQUEST", { message: "Use at most nanosecond precision." });
    const seconds = value.replace(/\.\d+/u, "");
    const millis = Date.parse(seconds);
    const nanos = BigInt(millis) * 1_000_000n + BigInt(fraction.padEnd(9, "0"));

    if (nanos < 0n || nanos > 9_223_372_036_854_775_807n)
        throw new ORPCError("BAD_REQUEST", {
            message: "Timestamp is outside the supported range.",
        });

    return {
        nanos,
        text: `${new Date(millis).toISOString().slice(0, 19)}.${fraction.padEnd(9, "0")}Z`,
    };
}

// Standard SQL strings, not LIKE patterns: %, _ and backslashes remain literal.
function literal(value: string) {
    if (value.includes("\0"))
        throw new ORPCError("BAD_REQUEST", { message: "NUL is not allowed in log searches." });

    return `'${value.replaceAll("'", "''")}'`;
}

/** The system-managed monitoring resource is deployed by InitializeCluster, not DeployResource. */
export async function isMonitoringResource(db: Database, resourceId: string) {
    const [row] = await db
        .select({ id: clusterMonitoring.resourceId })
        .from(clusterMonitoring)
        .where(eq(clusterMonitoring.resourceId, resourceId))
        .limit(1);

    return Boolean(row);
}

// How many deploys in a row without a ready one are read for the services they started.
const MAX_ATTEMPTS = 100;

async function deployedServices(
    db: Database,
    cluster: LogCluster,
    resource: typeof resources.$inferSelect,
    signal: AbortSignal,
) {
    const monitoring = await isMonitoringResource(db, resource.id);

    const attempts = (limit: number, status?: "ready") =>
        db
            .select({
                id: deployments.id,
                status: deployments.status,
            })
            .from(deployments)
            .innerJoin(
                resourceDeploymentInputs,
                eq(resourceDeploymentInputs.deploymentId, deployments.id),
            )
            .where(
                and(
                    eq(deployments.resourceId, resource.id),
                    eq(deployments.clusterId, cluster.id),
                    status && eq(deployments.status, status),
                    sql`(${deployments.status} = 'ready' OR EXISTS (
                SELECT 1 FROM deployment_logs l WHERE l.deployment_id = ${deployments.id}
                AND l.text = 'Deploying Compose to the cluster.' AND l.metadata->>'event' = 'step'
            ))`,
                ),
            )
            .orderBy(newestDeploymentFirst, desc(deployments.id))
            .limit(limit)
            .catch((error) => {
                if (
                    error instanceof DrizzleQueryError &&
                    v.is(v.object({ code: v.picklist(["42P01", "42703"]) }), error.cause)
                )
                    throw new ORPCError("PRECONDITION_FAILED", {
                        message:
                            "Database schema is out of date. Run pnpm db:migrate on the server.",
                    });

                throw new ORPCError("INTERNAL_SERVER_ERROR", {
                    message: "Unable to read resource deployment history.",
                });
            });

    const candidates = monitoring ? [] : await attempts(MAX_ATTEMPTS);

    // shortcut: services only an older failed attempt started are left out; raise MAX_ATTEMPTS if one is missed.
    if (
        candidates.length === MAX_ATTEMPTS &&
        candidates.every((candidate) => candidate.status !== "ready")
    )
        candidates.push(...(await attempts(1, "ready")));

    const names = new Set<string>(monitoring ? [GREPTIME_SERVICE, ALLOY_SERVICE] : []);

    // Services can exist before Clowder deploys them (deployed outside Clowder, or a deployment
    // that is queued or failed early). Only fall back to the mutable saved prefix when there are
    // no deployment snapshots yet, so flipping `prefixNames` after deploy can't reach other services.
    if (candidates.length === 0 && resource.spec?.trim())
        for (const name of formatComposeFile(resource.spec, resourceComposePrefix(resource))
            .serviceNames)
            names.add(name);

    // A failed partial deploy can leave services from the last successful snapshot alive.
    // Include subsequent attempted snapshots, never a queued or editable draft.
    for (const candidate of candidates) {
        signal.throwIfAborted();

        // Fetch one body at a time and stop at the latest ready deployment. Older
        // candidates are metadata only, not a hundred copies of a 4 MiB spec.
        const [snapshot] = await db
            .select({
                spec: deployments.spec,
                prefix: resourceDeploymentInputs.prefix,
            })
            .from(deployments)
            .leftJoin(
                resourceDeploymentInputs,
                eq(resourceDeploymentInputs.deploymentId, deployments.id),
            )
            .where(eq(deployments.id, candidate.id));

        if (!snapshot?.spec) throw new Error("Deployment snapshot is unavailable.");

        for (const name of formatComposeFile(snapshot.spec, snapshot.prefix ?? undefined)
            .serviceNames)
            names.add(name);

        if (candidate.status === "ready") break;
    }

    if (names.size > 100) throw new Error("Too many deployed services.");

    const uc = ucClient(cluster.sidecarUrl, {
        token: cluster.sidecarToken,
        certificate: cluster.sidecarCertificate,
    });

    const services: LogService[] = [];

    // User resources must never reach Clowder's own services or another resource's deployed services.
    const emptyOthers: string[] = [];

    const [reserved, { others }] = monitoring
        ? [new Set<string>(), { others: emptyOthers }]
        : await Promise.all([
              clusterReservedServices(db, cluster.id, resource.id),
              deployedServiceNames(db, cluster.id, resource.id),
          ]);

    const otherServices = new Set(others);

    const serviceNames = [...names].filter(
        (name) =>
            monitoring ||
            (!reserved.has(name) &&
                !otherServices.has(name) &&
                name !== GREPTIME_SERVICE &&
                name !== ALLOY_SERVICE &&
                !name.startsWith("clowder-monitoring-")),
    );

    for (let offset = 0; offset < serviceNames.length; offset += 8) {
        const batch = await Promise.all(
            serviceNames.slice(offset, offset + 8).map(async (name) => {
                signal.throwIfAborted();

                if (!v.is(identifier, name)) throw new Error("Invalid deployed service name.");

                const result = await uc.GET("/api/v1/services/{id}", {
                    params: { path: { id: name } },
                    signal,
                });

                if (result.response.status === 404) return null;
                const service = await unwrap(result);

                if (service.name !== name || !v.is(identifier, service.id))
                    throw new Error("Invalid service inspection.");

                return service;
            }),
        );

        for (const service of batch) if (service) services.push(service);
    }

    return { services, names: serviceNames };
}

function selectedServices<T extends { id: string }>(services: T[], ids: string[]) {
    return ids.map((id) => {
        const service = services.find((service) => service.id === id);

        if (!service)
            throw new ORPCError("BAD_REQUEST", {
                message:
                    "Select only current deployed resource services. Refresh the service list.",
            });

        return service;
    });
}

/** Where a resource's stored logs are read from, and which rows of `docker_logs` are its own. */
type LogSource = {
    greptime: GreptimeTransport;
    password: string;
    /** The column a row's service ID is in. */
    service: string;
    /** Columns `filter` reads besides the shared ones. */
    columns: string[];
    /** SQL matching the selected services' rows. */
    filter: string;
    /** A row's service name, from its service ID. */
    serviceName: (id: string) => string;
    /** Machine names by the IDs telemetry is labelled with. */
    machineNames: Promise<Map<string, string>>;
};

async function uncloudLogSource(
    db: Database,
    logCluster: LogCluster & { initializedAt: Date | null },
    resource: typeof resources.$inferSelect,
    serviceIds: string[],
    signal: AbortSignal,
): Promise<LogSource> {
    const services = selectedServices(
        (await deployedServices(db, logCluster, resource, signal)).services,
        serviceIds,
    );

    const [monitoring] = await db
        .select()
        .from(clusterMonitoring)
        .where(eq(clusterMonitoring.clusterId, logCluster.id));

    if (!monitoring || !logCluster.initializedAt)
        throw new ORPCError("PRECONDITION_FAILED", {
            message:
                "Historical logs require initialized cluster monitoring. Live logs remain available.",
        });

    const uc = ucClient(logCluster.sidecarUrl, {
        token: logCluster.sidecarToken,
        certificate: logCluster.sidecarCertificate,
    });

    return {
        greptime: sidecarTransport(uc),
        password: decryptMonitoringPassword(
            monitoring.encryptedPassword,
            appSecret(),
            logCluster.id,
        ),
        service: "uncloud_service_id",
        columns: [],
        filter: `uncloud_service_id IN (${services.map((service) => literal(service.id)).join(", ")})`,
        serviceName: (id) => {
            const service = services.find((service) => service.id === id);

            if (!service) throw new Error("Unexpected log service.");

            return service.name;
        },
        // Telemetry is labelled with Uncloud machine IDs; show names where known.
        machineNames: unwrap(uc.GET("/api/v1/machines", { signal })).then(
            ({ items }) => new Map(items.map((machine) => [machine.id, machine.name])),
            () => new Map<string, string>(),
        ),
    };
}

/** Whether a Kubernetes cluster runs Clowder's monitoring, and the password it was rendered with. */
async function kubernetesMonitoring(db: Database, clusterId: string) {
    const [cluster] = await db
        .select({
            capabilities: kubernetesClusters.capabilities,
            password: kubernetesClusters.monitoringPassword,
        })
        .from(kubernetesClusters)
        .where(eq(kubernetesClusters.clusterId, clusterId));

    return cluster;
}

async function kubernetesLogHistory(db: Database, clusterId: string) {
    const monitoring = await kubernetesMonitoring(db, clusterId);

    return {
        historyAvailable: Boolean(monitoring?.capabilities?.observability && monitoring.password),
        // Set in the components YAML, which Clowder doesn't read back.
        retentionDays: null,
    };
}

/**
 * The selected workloads' lines, back to the earliest stored one, within the resource's own
 * namespace. Rows carry only their pod, so they're matched by the `<workload>-` prefix its
 * controller names pods with, as `workloadOf` reads it.
 */
async function kubernetesLogSource(
    db: Database,
    clusterId: string,
    resource: typeof resources.$inferSelect,
    serviceIds: string[],
    signal: AbortSignal,
): Promise<LogSource> {
    const cluster = await kubernetesMonitoring(db, clusterId);

    capabilityMissing(cluster?.capabilities ?? null, "observability");

    if (!cluster?.password)
        throw new ORPCError("PRECONDITION_FAILED", {
            message: "Install monitoring from the cluster's page to keep logs.",
        });

    const target = await kubernetesLogTarget(db, clusterId, resource);

    const services = await kubernetesLogServices(target, signal);
    const workloads = services.map((service) => service.id);

    // A pod belongs to the longest workload name prefixing it, so `web` leaves out `web-api`'s pods.
    // shortcut: matched by name, since rows keep no owner; a removed `web-api`'s old lines read as `web`'s. Store a workload label if that misleads.
    const pods = selectedServices(services, serviceIds)
        .map(({ id }) => {
            const longer = workloads.filter((name) => name.startsWith(`${id}-`));

            return `pod = ${literal(id)} OR (starts_with(pod, ${literal(`${id}-`)})${longer
                .map((name) => ` AND NOT starts_with(pod, ${literal(`${name}-`)})`)
                .join("")})`;
        })
        .join(" OR ");

    return {
        greptime: greptimeProxy(target.client),
        password: decryptMonitoringPassword(cluster.password, appSecret(), clusterId),
        service: "pod",
        columns: ["namespace", "clowder_resource"],
        filter: `namespace = ${literal(target.namespace)} AND clowder_resource = ${literal(resource.id)} AND (${pods})`,
        serviceName: (pod) => workloadOf(pod, workloads),
        // Nodes are labelled by name.
        machineNames: Promise.resolve(new Map()),
    };
}

async function logHistory(
    db: Database,
    cluster: {
        id: string;
        initializedAt: Date | null;
        configuration: { retentionDays: number } | null;
    },
) {
    const [monitoring] = await db
        .select({ id: clusterMonitoring.clusterId })
        .from(clusterMonitoring)
        .where(eq(clusterMonitoring.clusterId, cluster.id));

    const historyAvailable = Boolean(monitoring && cluster.initializedAt);

    return {
        historyAvailable,
        retentionDays: historyAvailable ? (cluster.configuration?.retentionDays ?? null) : null,
    };
}

async function requireLiveAccess(
    db: Database,
    session: NonNullable<Context["session"]>,
    organizationId: string,
    projectId: string,
    resourceId: string,
    clusterId: string,
    signal: AbortSignal,
) {
    const forbidden = () =>
        new ORPCError("FORBIDDEN", {
            message: "Log access expired. Sign in and refresh the resource.",
        });

    const expired = new AbortController();
    const cancelled = Promise.withResolvers<never>();

    const stop = () => {
        expired.abort();
        cancelled.reject(new Error("Log authorization interrupted or timed out."));
    };

    const timer = setTimeout(stop, 5_000);
    signal.addEventListener("abort", stop, { once: true });

    if (signal.aborted) stop();

    try {
        await Promise.race([
            cancelled.promise,
            db.transaction(async (tx) => {
                // The independent deadline also covers pool acquisition/BEGIN. If a
                // queued acquisition completes late, skip authorization and release it.
                expired.signal.throwIfAborted();
                await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
                expired.signal.throwIfAborted();

                const result = await tx.execute<{
                    environmentId: string;
                    isInternal: boolean | null;
                }>(sql`SELECT r.environment_id AS "environmentId", p.is_internal AS "isInternal" FROM session s
            JOIN clusters c ON c.organization_id = s.active_organization_id AND c.id = ${clusterId}
            JOIN projects p ON p.cluster_id = c.id AND p.id = ${projectId}
            JOIN resources r ON r.project_id = p.id AND r.id = ${resourceId} AND r.type IN ('compose', 'database', 'manifests')
            WHERE s.id = ${session.session.id} AND s.active_organization_id = ${organizationId} LIMIT 1`);

                const [resource] = result.rows;

                if (!resource || !(await isLiveSession(tx, session))) throw forbidden();

                const access = accessFor(
                    (await loadMemberGrants(tx, session.user.id, organizationId)) ?? [],
                    { domain: "resources", action: "read" },
                );

                if (
                    (resource.isInternal && access.targets.scope !== "all") ||
                    !canAccessEnvironment(access, projectId, resource.environmentId)
                )
                    throw forbidden();
            }),
        ]);
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
    }
}

const MAX_LOG_BATCH = 500;

const IDLE = Symbol("idle");

/** Resolves after pending I/O callbacks, so lines already received are read before it wins. */
function idle() {
    return new Promise<typeof IDLE>((resolve) => setImmediate(() => resolve(IDLE)));
}

async function* serviceEvents(
    cluster: LogCluster,
    service: LogService,
    signal: AbortSignal,
): AsyncGenerator<ResourceLogEvent> {
    const controller = new AbortController();
    const upstreamSignal = AbortSignal.any([signal, controller.signal]);
    const opened = Promise.withResolvers<void>();
    let validated = false;
    let retryable = true;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let iterator: AsyncGenerator<LogEvent> | undefined;
    // Lines the sidecar sends together (the tail, bursts) go out as one event, not one per line.
    let batch: ResourceLog[] = [];

    try {
        const uc = ucClient(cluster.sidecarUrl, {
            token: cluster.sidecarToken,
            certificate: cluster.sidecarCertificate,
            // Observe headers without changing the existing uc.stream.serviceLogs transport.
            fetch: async (request) => {
                const response = await sidecarFetch(cluster.sidecarCertificate)(request);

                if (
                    !response.ok ||
                    !response.body ||
                    !response.headers.get("content-type")?.startsWith("text/event-stream")
                ) {
                    retryable = [404, 408, 429].includes(response.status) || response.status >= 500;
                    await response.body?.cancel();
                    throw new Error("Unable to open log stream.");
                }

                const reader = response.body.getReader();

                const cancel = () => {
                    void reader.cancel().catch(() => {});
                };

                upstreamSignal.addEventListener("abort", cancel, { once: true });

                if (upstreamSignal.aborted) cancel();
                let frameBytes = 0;
                let lineBytes = 0;

                const body = new ReadableStream<Uint8Array>({
                    async pull(target) {
                        try {
                            const { value, done } = await reader.read();

                            if (done) {
                                target.close();

                                return;
                            }

                            if (value.byteLength > 1024 * 1024) {
                                retryable = false;
                                throw new Error("Log chunk too large.");
                            }

                            // Bound even incomplete/malicious SSE frames before the shared parser buffers them.
                            for (const byte of value) {
                                if (++frameBytes > 64 * 1024) {
                                    retryable = false;
                                    throw new Error("Log frame too large.");
                                }

                                if (byte === 10) {
                                    if (lineBytes === 0) frameBytes = 0;
                                    lineBytes = 0;
                                } else if (byte !== 13) lineBytes++;
                            }

                            target.enqueue(value);
                        } catch (error) {
                            target.error(error);
                            cancel();
                        }
                    },
                    async cancel() {
                        upstreamSignal.removeEventListener("abort", cancel);
                        await reader.cancel().catch(() => {});
                    },
                });

                clearTimeout(timeout);
                validated = true;
                opened.resolve();

                return new Response(body, { headers: response.headers });
            },
        });

        iterator = uc.stream.serviceLogs(service.id, {
            follow: true,
            tail: 100,
            signal: upstreamSignal,
        });
        let next = iterator.next();
        void next.catch(() => {});
        await Promise.race([opened.promise, next]);

        if (!validated || upstreamSignal.aborted) throw new Error("Unable to open log stream.");
        yield { type: "status", serviceId: service.id, state: "connected" };

        for (;;) {
            // Wait for a line only while nothing is batched; otherwise flush once upstream idles.
            const result = batch.length === 0 ? await next : await Promise.race([next, idle()]);

            if (result === IDLE) {
                yield { type: "logs", logs: batch };
                batch = [];
                continue;
            }

            if (upstreamSignal.aborted) break;

            if (result.done) throw new Error("Log stream closed.");
            const event = v.parse(liveEvent, result.value);

            if (event.error) throw new Error("Service log failure.");

            if (event.stream !== "heartbeat") {
                if (
                    event.message === undefined ||
                    (event.metadata?.serviceId && event.metadata.serviceId !== service.id)
                ) {
                    retryable = false;
                    throw new Error("Invalid service log event.");
                }

                batch.push({
                    timestamp: canonicalTime(event.timestamp).text,
                    serviceId: service.id,
                    serviceName: service.name,
                    message: event.message,
                    machine: event.metadata?.machineId ?? null,
                    container: event.metadata?.containerId ?? null,
                    stream: event.stream === "unknown" ? null : event.stream,
                });

                if (batch.length >= MAX_LOG_BATCH) {
                    yield { type: "logs", logs: batch };
                    batch = [];
                }
            }

            next = iterator.next();
        }

        if (!signal.aborted) throw new Error("Log stream interrupted.");
    } catch (error) {
        controller.abort();
        retryable = retryable && !(error instanceof v.ValiError) && !(error instanceof ORPCError);

        // Lines read before the failure are still valid, so deliver them before the status.
        if (batch.length > 0 && !signal.aborted) yield { type: "logs", logs: batch };

        if (!signal.aborted)
            yield {
                type: "status",
                serviceId: service.id,
                state: retryable ? "reconnecting" : "error",
                message: retryable
                    ? "Service logs interrupted. Retrying automatically."
                    : "Invalid log response or exceeded the 32 KiB log / 64 KiB event limit. Reconnect to retry.",
            };
    } finally {
        clearTimeout(timeout);
        controller.abort();
        await iterator?.return(undefined).catch(() => {});
    }
}

async function* followServiceEvents(
    cluster: LogCluster,
    service: LogService,
    signal: AbortSignal,
    refreshers: Map<string, () => Promise<void>>,
    rediscover: () => ReturnType<typeof deployedServices>,
): AsyncGenerator<ResourceLogEvent> {
    const uc = ucClient(cluster.sidecarUrl, {
        token: cluster.sidecarToken,
        certificate: cluster.sidecarCertificate,
    });

    const watcherId = service.id;
    let cycle = new AbortController();
    let replacement: LogService | undefined;
    let fingerprint: string | undefined;
    let inspectionError: "retry" | "terminal" | undefined;
    let inspecting = false;
    let waiting = false;
    const containerNames = new Map<string, string>();

    const refresh = async (initial?: LogService) => {
        if (inspecting || signal.aborted || inspectionError === "terminal") return;
        inspecting = true;
        let retryable = !initial;

        try {
            let current =
                initial ??
                (await unwrap(
                    uc.GET("/api/v1/services/{id}", {
                        params: { path: { id: service.name } },
                        signal: bounded(signal, 5_000),
                    }),
                ));

            retryable = false;

            if (current.name !== service.name || !v.is(identifier, current.id))
                throw new Error("Invalid service identity.");

            if (current.id !== service.id) {
                // A name match alone is not enough: recheck the resource's current deployed scope.
                retryable = true;
                const deployed = await rediscover();
                signal.throwIfAborted();

                if (!deployed.names.includes(service.name)) {
                    retryable = false;
                    throw new Error("Service is no longer deployed for this resource.");
                }

                const next = deployed.services.find((candidate) => candidate.name === service.name);

                if (!next) throw new Error("Deployed service is temporarily unavailable.");
                retryable = false;
                current = next;
            }

            const containers = v.parse(
                v.array(
                    v.object({
                        machineId: v.string(),
                        container: v.object({
                            Id: v.string(),
                            Name: optionalLabel,
                            State: v.nullish(
                                v.object({
                                    Running: v.optional(v.boolean()),
                                    Status: v.optional(v.string()),
                                }),
                            ),
                        }),
                    }),
                ),
                current.containers,
            );

            containerNames.clear();

            for (const { machineId, container } of containers) {
                const name = container.Name?.replace(/^\//u, "");

                if (name) containerNames.set(`${machineId}:${container.Id}`, name);
            }

            const next = JSON.stringify(
                containers
                    .map(({ machineId, container }) =>
                        JSON.stringify([
                            machineId,
                            container.Id,
                            container.State?.Running ?? null,
                            container.State?.Status ?? null,
                        ]),
                    )
                    .sort(),
            );

            inspectionError = undefined;
            replacement = current.id === service.id ? undefined : current;

            if (fingerprint !== undefined && (replacement || next !== fingerprint || waiting))
                cycle.abort();
            fingerprint = next;
        } catch (error) {
            if (!signal.aborted) {
                inspectionError =
                    retryable &&
                    (!(error instanceof UcApiError) ||
                        [0, 404, 408, 429].includes(error.status) ||
                        error.status >= 500)
                        ? "retry"
                        : "terminal";
                cycle.abort();
            }
        } finally {
            inspecting = false;
        }
    };

    refreshers.set(watcherId, refresh);

    try {
        // Discovery already inspected this service; reuse it instead of another round trip.
        await refresh(service);

        while (!signal.aborted) {
            const combined = AbortSignal.any([signal, cycle.signal]);
            const changed = Promise.withResolvers<void>();
            const wake = () => changed.resolve();
            combined.addEventListener("abort", wake, { once: true });

            if (combined.aborted) wake();

            try {
                if (inspectionError) {
                    const failure = inspectionError;
                    waiting = true;
                    yield {
                        type: "status",
                        serviceId: service.id,
                        state: failure === "retry" ? "reconnecting" : "error",
                        message:
                            failure === "retry"
                                ? "Service could not be inspected. Retrying automatically."
                                : "Service is no longer in this resource or its inspection was invalid.",
                    };

                    if (failure === "terminal") return;
                } else {
                    for await (const event of serviceEvents(cluster, service, combined)) {
                        if (event.type === "status" && event.state === "reconnecting")
                            waiting = true;

                        if (event.type === "logs")
                            for (const log of event.logs)
                                if (log.container)
                                    log.container =
                                        containerNames.get(`${log.machine}:${log.container}`) ??
                                        log.container;
                        yield event;

                        if (event.type === "status" && event.state === "error") return;
                    }
                }

                // Retry only after the next successful inspection, even if replicas are unchanged.
                waiting = true;
                await changed.promise;
            } finally {
                combined.removeEventListener("abort", wake);
            }

            if (signal.aborted) return;
            cycle = new AbortController();
            waiting = false;

            if (!inspectionError) {
                const serviceId = service.id;

                if (replacement) {
                    service = replacement;
                    replacement = undefined;
                    yield {
                        type: "reset",
                        serviceId,
                        replacement: { id: service.id, name: service.name },
                    };
                } else yield { type: "reset", serviceId };
            }
        }
    } finally {
        refreshers.delete(watcherId);
        cycle.abort();
    }
}

const logProcedure = organizationProcedure
    .meta(scope("resources", "read"))
    .input(v.object(scopeInput))
    .use(resourceReadMiddleware)
    .use(async ({ context, next }) => {
        const [cluster] = await context.db
            .select({
                id: clusters.id,
                isInternal: projects.isInternal,
                sidecarUrl: clusters.sidecarUrl,
                sidecarToken: clusters.sidecarToken,
                sidecarCertificate: clusters.sidecarCertificate,
                initializedAt: clusters.initializedAt,
                configuration: clusters.initializationConfiguration,
            })
            .from(clusters)
            .innerJoin(projects, eq(projects.clusterId, clusters.id))
            .where(
                and(
                    eq(projects.id, context.resource.projectId),
                    eq(clusters.organizationId, context.organizationId),
                ),
            );

        if (!cluster) throw new ORPCError("NOT_FOUND");

        if (cluster.isInternal && context.access.targets.scope !== "all")
            throw new ORPCError("FORBIDDEN", {
                message: "Reading internal cluster logs needs organization-wide access.",
            });

        // Kubernetes clusters have no sidecar: their live logs come from pods/log instead.
        return next({
            context: { logCluster: hasSidecar(cluster) ? cluster : null, clusterId: cluster.id },
        });
    });

export const resourceLogsRouter = {
    listLogServices: logProcedure.handler(
        async ({ context: { db, logCluster, clusterId, resource }, signal }) => {
            if (!logCluster) {
                const target = await kubernetesLogTarget(db, clusterId, resource);

                const services = await kubernetesLogServices(
                    target,
                    bounded(signal, REQUEST_TIMEOUT_MS),
                );

                return {
                    services: services.map(({ id, name }) => ({ id, name })),
                    ...(await kubernetesLogHistory(db, clusterId)),
                };
            }

            try {
                const { services } = await deployedServices(
                    db,
                    logCluster,
                    resource,
                    bounded(signal, REQUEST_TIMEOUT_MS),
                );

                const history = await logHistory(db, logCluster);

                return {
                    // Inspections include container environment values; only expose identity here.
                    services: services.map(({ id, name }) => ({ id, name })),
                    ...history,
                };
            } catch (error) {
                if (error instanceof ORPCError) throw error;
                throw new ORPCError("BAD_GATEWAY", {
                    message: "Unable to inspect deployed log services. Check sidecar connectivity.",
                });
            }
        },
    ),

    /** The resource's pods as `kubectl describe pod` prints them. */
    describePods: logProcedure.handler(
        async ({ context: { access, db, logCluster, clusterId, resource }, signal }) => {
            if (logCluster)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "Only resources on Kubernetes clusters have pods.",
                });

            const { client, namespace } = await kubernetesLogTarget(db, clusterId, resource);

            const pods = await resourcePods(
                client,
                namespace,
                [resource.id],
                bounded(signal, REQUEST_TIMEOUT_MS),
            );

            const readable = canReadSecrets(access, resource);

            return pods.map((pod) => ({
                name: pod.metadata.name,
                description: describePod(pod, readable),
            }));
        },
    ),

    streamLogs: logProcedure
        .use(requireAuth)
        .input(
            v.pipe(
                v.object({
                    ...scopeInput,
                    serviceIds: v.optional(serviceIdsInput),
                    serviceNames: v.optional(serviceIdsInput),
                }),
                v.check(
                    (input) => input.serviceIds === undefined || input.serviceNames === undefined,
                    "Select services by either ID or name, not both.",
                ),
            ),
        )
        .handler(async ({ context, input, signal }) => {
            return cancellableStream(async function* (signal): AsyncGenerator<ResourceLogEvent> {
                const { db, session, organizationId, clusterId } = context;
                const controller = new AbortController();
                let failure: ORPCError<string, unknown> | undefined;
                const refreshers = new Map<string, () => Promise<void>>();
                let rediscovering: ReturnType<typeof deployedServices> | undefined;

                const rediscover = (logCluster: NonNullable<typeof context.logCluster>) => {
                    // Share a refresh when several services are recreated in the same deployment.
                    rediscovering ??= (async () => {
                        const [resource] = await db
                            .select()
                            .from(resources)
                            .where(
                                and(
                                    eq(resources.id, input.resourceId),
                                    eq(resources.projectId, input.projectId),
                                ),
                            );

                        combined.throwIfAborted();

                        if (!resource) throw new ORPCError("NOT_FOUND");

                        return deployedServices(
                            db,
                            logCluster,
                            resource,
                            bounded(combined, REQUEST_TIMEOUT_MS),
                        );
                    })().finally(() => {
                        rediscovering = undefined;
                    });

                    return rediscovering;
                };

                // Refresh authorization during discovery, idle tails and browser backpressure.
                const auth = recheckAccess(async () => {
                    if (combined.aborted) return;

                    try {
                        await requireLiveAccess(
                            db,
                            session,
                            organizationId,
                            input.projectId,
                            input.resourceId,
                            clusterId,
                            combined,
                        );

                        // Replica discovery is per service and must never delay the auth deadline.
                        for (const refresh of refreshers.values()) void refresh();
                    } catch (error) {
                        if (combined.aborted) return;
                        console.error("Log access check failed", error);
                        failure = new ORPCError("FORBIDDEN", {
                            message:
                                "Log access expired or could not be verified. Refresh the resource.",
                        });
                        throw failure;
                    }
                }, 15_000);

                const combined = AbortSignal.any([signal, controller.signal, auth.signal]);
                const iterators: AsyncGenerator<ResourceLogEvent>[] = [];
                let wake = () => {};

                const abort = () => wake();
                combined.addEventListener("abort", abort, { once: true });

                try {
                    if (combined.aborted) return;
                    await auth.recheck();

                    if (failure) throw failure;

                    if (combined.aborted) return;

                    if (!context.logCluster) {
                        const target = await kubernetesLogTarget(db, clusterId, context.resource);

                        for await (const event of kubernetesLogEvents(
                            target,
                            // A Kubernetes service's ID is its workload's name.
                            input.serviceNames ?? input.serviceIds,
                            await kubernetesLogHistory(db, clusterId),
                            combined,
                        )) {
                            // Lines buffered before access was revoked must not reach the viewer.
                            if (combined.aborted) break;
                            yield event;
                        }

                        if (failure) throw failure;

                        return;
                    }

                    const logCluster = context.logCluster;
                    let services: LogService[];

                    try {
                        const discovered = await deployedServices(
                            db,
                            logCluster,
                            context.resource,
                            bounded(combined, REQUEST_TIMEOUT_MS),
                        );

                        services = discovered.services;

                        if (input.serviceIds === undefined) {
                            const history = await logHistory(db, logCluster);

                            if (failure) throw failure;

                            if (combined.aborted) return;
                            yield {
                                type: "services",
                                services: services.map(({ id, name }) => ({ id, name })),
                                ...history,
                            };
                        }
                    } catch (error) {
                        if (failure) throw failure;

                        if (combined.aborted) return;

                        if (error instanceof ORPCError) throw error;
                        throw new ORPCError("BAD_GATEWAY", {
                            message: "Unable to inspect deployed log services.",
                        });
                    }

                    if (failure) throw failure;

                    if (combined.aborted) return;

                    const selected =
                        input.serviceNames !== undefined
                            ? services.filter((service) =>
                                  input.serviceNames!.includes(service.name),
                              )
                            : input.serviceIds === undefined
                              ? services.slice(0, 20)
                              : selectedServices(services, input.serviceIds);

                    // A deployment may temporarily remove selected names. End this attempt so
                    // the live client rediscovers them, never broadening the user's selection.
                    if (input.serviceNames && selected.length !== input.serviceNames.length) return;

                    const ready: { index: number; result: IteratorResult<ResourceLogEvent> }[] = [];

                    for (const service of selected)
                        iterators.push(
                            followServiceEvents(logCluster, service, combined, refreshers, () =>
                                rediscover(logCluster),
                            ),
                        );

                    // One outstanding read/event per service, including under a slow consumer.
                    // Repeated Promise.race would accumulate handlers on every idle service.
                    const read = (index: number) => {
                        void iterators[index]!.next()
                            .then((result) => {
                                ready.push({ index, result });
                                wake();
                            })
                            .catch(() => {
                                failure = new ORPCError("BAD_GATEWAY", {
                                    message: "Log stream interrupted. Reconnect to retry.",
                                });
                                controller.abort();
                            });
                    };

                    iterators.forEach((_, index) => read(index));
                    let remaining = iterators.length;

                    while (remaining && !combined.aborted) {
                        if (!ready.length)
                            await new Promise<void>((resolve) => {
                                wake = resolve;
                            });

                        if (combined.aborted) break;
                        const item = ready.shift()!;

                        if (item.result.done) remaining--;
                        else {
                            yield item.result.value;

                            if (!combined.aborted) read(item.index);
                        }
                    }

                    if (failure) throw failure;
                } finally {
                    auth.stop();
                    controller.abort();
                    combined.removeEventListener("abort", abort);
                    await Promise.all(iterators.map((iterator) => iterator.return(undefined)));
                }
            }, signal);
        }),

    searchLogs: logProcedure
        .input(
            v.object({
                ...selectionInput,
                start: timestamp,
                end: timestamp,
                query: v.pipe(
                    v.string(),
                    v.maxLength(4096),
                    v.check((value) => !value.includes("\0")),
                ),
                cursor: v.optional(v.pipe(v.string(), v.maxLength(2048))),
            }),
        )
        .handler(async ({ context: { db, logCluster, clusterId, resource }, input, signal }) => {
            const start = canonicalTime(input.start);
            const end = canonicalTime(input.end);

            if (end.nanos <= start.nanos || end.nanos - start.nanos > 366n * 86_400_000_000_000n)
                throw new ORPCError("BAD_REQUEST", {
                    message: "Choose a positive time window of at most 366 days (end exclusive).",
                });
            const querySignal = bounded(signal, 30_000);

            try {
                const source = logCluster
                    ? await uncloudLogSource(
                          db,
                          logCluster,
                          resource,
                          input.serviceIds,
                          querySignal,
                      )
                    : await kubernetesLogSource(
                          db,
                          clusterId,
                          resource,
                          input.serviceIds,
                          querySignal,
                      );

                const { greptime, password } = source;

                const scope = createHash("sha256")
                    .update(
                        JSON.stringify([
                            clusterId,
                            input.projectId,
                            input.resourceId,
                            [...input.serviceIds].sort(),
                            start.text,
                            end.text,
                            input.query,
                        ]),
                    )
                    .digest("hex");

                const sign = (payload: string) =>
                    createHmac("sha256", password)
                        .update(`clowder/log-cursor/v2-desc:${payload}`)
                        .digest();

                let cursor: v.InferOutput<typeof cursorSchema> | undefined;

                if (input.cursor) {
                    try {
                        const [payload, signature, extra] = input.cursor.split(".");

                        if (!payload || !signature || extra) throw new Error();
                        const decoded = Buffer.from(signature, "base64url");

                        if (decoded.length !== 32 || !timingSafeEqual(sign(payload), decoded))
                            throw new Error();
                        cursor = v.parse(
                            cursorSchema,
                            JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
                        );
                        const time = canonicalTime(cursor.timestamp);

                        if (
                            cursor.scope !== scope ||
                            time.nanos < start.nanos ||
                            time.nanos >= end.nanos
                        )
                            throw new Error();
                    } catch {
                        throw new ORPCError("BAD_REQUEST", {
                            message: "Invalid log cursor. Restart this search.",
                        });
                    }
                }

                const columns = await greptimeSql(
                    greptime,
                    password,
                    `SELECT column_name FROM information_schema.columns WHERE table_schema = '${MONITORING_DATABASE}' AND table_name = 'docker_logs'`,
                    querySignal,
                );

                if (columns.length === 0) return { logs: [], nextCursor: null };
                const names = new Set(columns.map((row) => v.parse(v.string(), row[0])));

                if (
                    ![
                        "greptime_timestamp",
                        source.service,
                        "line",
                        "machine_id",
                        "container",
                        "customer_id",
                        ...source.columns,
                    ].every((name) => names.has(name))
                )
                    throw new Error("Unexpected log table schema.");
                const stream = names.has("stream") ? '"stream"' : "CAST(NULL AS STRING)";

                // Walk older timestamps, retaining the boundary's unread ties via OFFSET.
                // Boundary OFFSET is stable for unchanged data, not snapshot isolation:
                // late arrivals/retention can shift equal-timestamp rows between requests.
                let pageSize = 200;
                let rows: unknown[][];

                for (;;) {
                    querySignal.throwIfAborted();

                    try {
                        rows = await greptimeSql(
                            greptime,
                            password,
                            `SELECT
                CAST(greptime_timestamp AS STRING) AS timestamp, ${source.service}, "line", machine_id, container, ${stream} AS log_stream
                FROM ${MONITORING_DATABASE}.docker_logs
                WHERE customer_id = ${literal(clusterId)}
                AND ${source.filter}
                AND greptime_timestamp >= to_timestamp_nanos(${literal(start.text)})
                AND greptime_timestamp < to_timestamp_nanos(${literal(end.text)})
                ${cursor ? `AND greptime_timestamp <= to_timestamp_nanos(${literal(cursor.timestamp)})` : ""}
                ${input.query ? `AND strpos(lower("line"), lower(${literal(input.query)})) > 0` : ""}
                ORDER BY greptime_timestamp DESC, ${source.service} ASC, machine_id ASC NULLS FIRST,
                    container ASC NULLS FIRST, "line" ASC, log_stream ASC NULLS FIRST
                LIMIT ${pageSize + 1} OFFSET ${cursor?.offset ?? 0}`,
                            querySignal,
                        );
                        break;
                    } catch (error) {
                        if (!(error instanceof GreptimeResponseTooLargeError) || pageSize === 1)
                            throw error;
                        // Retry the identical boundary, not a later page. Two maximum-size
                        // valid rows (one plus lookahead) fit even with nested JSON escaping.
                        pageSize = Math.max(1, Math.floor(pageSize / 2));
                    }
                }

                if (rows.length > pageSize + 1) throw new Error("Unexpected log page size.");

                const machineLabels = await source.machineNames;

                const logs = rows.slice(0, pageSize).map((row): ResourceLog => {
                    const [time, serviceId, message, machine, container, stream] = v.parse(
                        historicalRow,
                        row,
                    );

                    const serviceName = source.serviceName(serviceId);

                    const parsed = canonicalTime(
                        v.parse(timestamp, time.endsWith("Z") ? time : `${time}Z`),
                    );

                    if (parsed.nanos < start.nanos || parsed.nanos >= end.nanos)
                        throw new Error("Unexpected log timestamp.");

                    return {
                        timestamp: parsed.text,
                        // Kubernetes rows hold the pod; its service's ID is the workload's name.
                        serviceId: logCluster ? serviceId : serviceName,
                        serviceName,
                        message,
                        machine: machine ? (machineLabels.get(machine) ?? machine) : machine,
                        container,
                        stream,
                    };
                });

                while (Buffer.byteLength(JSON.stringify(logs)) > 1024 * 1024)
                    logs.length = Math.floor(logs.length / 2);

                let nextCursor: ResourceLogCursor | null = null;

                if (rows.length > logs.length) {
                    const last = logs.at(-1)!;

                    const offset =
                        logs.filter((log) => log.timestamp === last.timestamp).length +
                        (cursor?.timestamp === last.timestamp ? cursor.offset : 0);

                    if (!Number.isSafeInteger(offset))
                        throw new Error("Log cursor limit exceeded.");

                    const payload = Buffer.from(
                        JSON.stringify({ scope, timestamp: last.timestamp, offset }),
                    ).toString("base64url");

                    nextCursor = `${payload}.${sign(payload).toString("base64url")}`;
                }

                return { logs, nextCursor };
            } catch (error) {
                if (error instanceof ORPCError) throw error;
                throw new ORPCError("BAD_GATEWAY", {
                    message:
                        "Historical log query failed, timed out, or exceeded the 1 MiB response / 32 KiB row limit. Narrow the time window or search text.",
                });
            }
        }),
};
