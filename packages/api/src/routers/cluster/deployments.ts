import { ORPCError } from "@orpc/server";
import { cache } from "@clowder/cache";
import type { Database } from "@clowder/db";
import {
    cancelDeployment as cancelDeploymentRow,
    deleteSettledDeployment,
    getDeploymentWithLogs,
    listDeployments,
    liveDeploymentFirst,
    watchDeployment,
    watchDeploymentChanges,
} from "@clowder/db/deployments";
import {
    clusters,
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
    type DeploymentMetadata,
} from "@clowder/db/schema/index";
import { interpolateComposeVariables } from "@clowder/uncloud/ingress";
import { cancelDeploymentJob } from "@clowder/workflows/runtime";
import type { Grant } from "@clowder/db/member-grants";
import { markSandboxFailed } from "@clowder/db/sandboxes";
import { and, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { parseEnv } from "@clowder/config/env-lines";
import * as v from "valibot";
import YAML from "yaml";
import { audit } from "../../audit";
import type { Context } from "../../context";
import { organizationProcedure } from "../..";
import { liveGrants } from "../../grants";
import {
    accessFor,
    allowedEnvironmentColumns,
    assertEnvironmentAccess,
    assertScope,
    canAccessEnvironment,
    hasScope,
    scope,
    type Access,
    type ScopeMeta,
} from "../../scopes";
import {
    canReadSecrets,
    HIDDEN_VALUE,
    hideEnvValues,
    hideSpecValues,
    readsEveryValue,
} from "../../secrets";
import { cancellableStream } from "../../stream";

const STREAM_AUTH_RECHECK_MS = 60_000;

const MAX_OWNED_CLUSTER_CACHE = 500;

/** `buildSpec` without its builder's Compose file, whose values belong to another resource. */
function withoutBuilder(buildSpec: string) {
    const document = YAML.parseDocument(buildSpec);
    const name: unknown = document.getIn(["x-builder", "name"]);

    if (document.has("x-builder")) document.set("x-builder", { name });

    return document.toString();
}

/** Where a deployment's resource is now, which may not be where it was deployed. */
async function deploymentPlace(db: Database, resourceId: string | null) {
    const [resource] = resourceId
        ? await db
              .select({ projectId: resources.projectId, environmentId: resources.environmentId })
              .from(resources)
              .where(eq(resources.id, resourceId))
        : [];

    return resource ?? { projectId: null, environmentId: null };
}

async function canAccessDeployment(
    db: Database,
    access: Access,
    resourceId: string | null,
): Promise<boolean> {
    if (access.targets.scope === "all") return true;

    const { projectId, environmentId } = await deploymentPlace(db, resourceId);

    return projectId !== null && canAccessEnvironment(access, projectId, environmentId);
}

async function isStreamAuthorized(
    { apiKey, db, session }: Pick<Context, "apiKey" | "db" | "session">,
    organizationId: string,
    check: (grants: readonly Grant[]) => Promise<boolean> | boolean,
): Promise<boolean> {
    const grants = await liveGrants({ apiKey, db, session }, organizationId);

    return Boolean(grants && (await check(grants)));
}

function isTerminalStatus(status: string) {
    return status === "ready" || status === "failed" || status === "cancelled";
}

async function requireOrgCluster(db: Database, organizationId: string, clusterId: string) {
    const [cluster] = await db
        .select({ id: clusters.id })
        .from(clusters)
        .where(and(eq(clusters.id, clusterId), eq(clusters.organizationId, organizationId)))
        .limit(1);

    if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

    return cluster;
}

async function assertDeploymentAccess(db: Database, access: Access, resourceId: string | null) {
    if (access.targets.scope === "all") return;

    if (!resourceId)
        throw new ORPCError("FORBIDDEN", {
            message: "This needs access to the whole organization.",
        });

    const { projectId, environmentId } = await deploymentPlace(db, resourceId);

    if (projectId === null) throw new ORPCError("NOT_FOUND", { message: "Deployment not found." });

    assertEnvironmentAccess(access, projectId, environmentId);
}

const clusterJob: ScopeMeta = { domain: "clusters", action: "write" };

const sandboxJob: ScopeMeta = { domain: "sandboxes", action: "write" };

// What starting each of these takes; any other deployment only takes `resources:deploy`.
const jobScopes = new Map([
    ["InitializeCluster", clusterJob],
    ["ProvisionCluster", clusterJob],
    ["AddMachine", clusterJob],
    ["ProvisionSandbox", sandboxJob],
    ["DestroySandbox", sandboxJob],
]);

/** Cancelling or deleting a cluster's or sandbox's job also takes the permission that starts it. */
async function assertJobAccess(
    db: Database,
    access: Access,
    { name, resourceId }: { name: string; resourceId: string | null },
) {
    await assertDeploymentAccess(db, access, resourceId);

    const needed = jobScopes.get(name);

    if (!needed) return;

    assertScope(access.grants, needed);
    await assertDeploymentAccess(db, accessFor(access.grants, needed), resourceId);
}

const imagesSchema = v.object({
    services: v.record(v.string(), v.fallback(v.object({ image: v.optional(v.string()) }), {})),
});

/** Each service's image, as written. */
function composeImages(spec: string | null) {
    try {
        const compose = v.safeParse(
            imagesSchema,
            YAML.parse(spec ?? "", { merge: true, maxAliasCount: 100 }),
        );

        return compose.success
            ? Object.entries(compose.output.services).flatMap(([service, { image }]) =>
                  image ? [{ service, image }] : [],
              )
            : [];
    } catch {
        // An unreadable snapshot has no images; the panel falls back to the resource name.
        return [];
    }
}

/** The images a resource names without Variables. */
export function literalImages({
    spec,
    draftSpec,
}: {
    spec: string | null;
    draftSpec: string | null;
}) {
    return new Set(
        [spec, draftSpec]
            .flatMap(composeImages)
            .flatMap(({ image }) => (image.includes("$") ? [] : image)),
    );
}

/**
 * Each service's image, with `${VAR:-default}` resolved from that deployment's Variables. Only for
 * deployments the worker hasn't resolved yet (queued, or from before it saved `metadata.images`).
 */
export function deployedImages(spec: string | null, envText: string | null) {
    const env = parseEnv(envText ?? "");

    return Object.fromEntries(
        composeImages(spec).map(({ service, image }) => [
            service,
            interpolateComposeVariables(image, (name) => env[name]),
        ]),
    );
}

/** A deployment without what may show a value, for someone they're hidden from. */
function hideDeploymentValues<
    Row extends {
        spec: string | null;
        buildSpec?: string | null;
        metadata: DeploymentMetadata | null;
        error: string | null;
        logs?: { text: string }[];
    },
>(
    access: Access,
    row: Row,
    place: { projectId: string | null; environmentId: string | null },
): Row {
    const readable =
        place.projectId && place.environmentId
            ? canReadSecrets(access, {
                  projectId: place.projectId,
                  environmentId: place.environmentId,
              })
            : // A cluster's own deployments, like its monitoring stack's, belong to no project.
              readsEveryValue(access);

    const buildSpec =
        row.buildSpec && !readsEveryValue(access) ? withoutBuilder(row.buildSpec) : row.buildSpec;

    if (readable) return buildSpec === row.buildSpec ? row : { ...row, buildSpec };

    return {
        ...row,
        spec: row.spec && hideSpecValues(row.spec),
        ...(buildSpec && { buildSpec: hideSpecValues(buildSpec) }),
        // Variables were filled into these, and logs and errors may quote any value.
        metadata: row.metadata && { ...row.metadata, images: undefined, urls: undefined },
        error: row.error && HIDDEN_VALUE,
        ...(row.logs && { logs: row.logs.map((log) => ({ ...log, text: HIDDEN_VALUE })) }),
    };
}

export const deploymentsRouter = {
    streamDeployment: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                deploymentId: v.pipe(v.string(), v.uuid()),
                afterId: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
            }),
        )
        .handler(({ context: { access, apiKey, db, organizationId, session }, input, signal }) =>
            cancellableStream(async function* (streamSignal) {
                const [deployment] = await db
                    .select({
                        clusterId: deployments.clusterId,
                        resourceId: deployments.resourceId,
                    })
                    .from(deployments)
                    .where(eq(deployments.id, input.deploymentId));

                if (!deployment)
                    throw new ORPCError("NOT_FOUND", { message: "Deployment not found." });

                await requireOrgCluster(db, organizationId, deployment.clusterId);
                await assertDeploymentAccess(db, access, deployment.resourceId);
                let current = access;

                const authAbort = new AbortController();
                let lastAuthCheck = Date.now();

                const checkAuth = async () => {
                    lastAuthCheck = Date.now();

                    const allowed = await isStreamAuthorized(
                        { apiKey, db, session },
                        organizationId,
                        (grants) => {
                            current = accessFor(grants, { domain: "resources", action: "read" });

                            return canAccessDeployment(db, current, deployment.resourceId);
                        },
                    );

                    if (!allowed) authAbort.abort();
                };

                const timer = setInterval(() => {
                    void checkAuth().catch(() => authAbort.abort());
                }, STREAM_AUTH_RECHECK_MS);

                timer.unref();

                try {
                    for await (const event of watchDeployment(db, input.deploymentId, {
                        afterId: input.afterId,
                        signal: AbortSignal.any([streamSignal, authAbort.signal]),
                    })) {
                        if (Date.now() - lastAuthCheck >= STREAM_AUTH_RECHECK_MS) {
                            await checkAuth();

                            if (authAbort.signal.aborted) return;
                        }

                        const place = await deploymentPlace(db, deployment.resourceId);

                        // It may have moved since the last check of who may read it.
                        if (current.targets.scope !== "all") {
                            const { projectId, environmentId } = place;

                            if (
                                !projectId ||
                                !canAccessEnvironment(current, projectId, environmentId)
                            )
                                return;
                        }

                        const { logs, ...visible } = hideDeploymentValues(
                            current,
                            { ...event.deployment, logs: event.logs },
                            place,
                        );

                        yield { ...event, deployment: visible, logs };
                    }
                } finally {
                    clearInterval(timer);
                }
            }, signal),
        ),

    watchDeployments: organizationProcedure
        .meta(scope("resources", "read", { orgWideOnly: true }))
        .handler(({ context: { apiKey, db, organizationId, session }, signal }) =>
            cancellableStream(async function* (streamSignal) {
                // A cluster never changes organization, so each one is checked once per stream.
                const owned = new Map<string, boolean>();
                const authAbort = new AbortController();
                let lastAuthCheck = Date.now();

                const checkAuth = async () => {
                    lastAuthCheck = Date.now();

                    const allowed = await isStreamAuthorized(
                        { apiKey, db, session },
                        organizationId,
                        (grants) =>
                            hasScope(grants, {
                                domain: "resources",
                                action: "read",
                                orgWideOnly: true,
                            }),
                    );

                    if (!allowed) authAbort.abort();
                };

                const timer = setInterval(() => {
                    void checkAuth().catch(() => authAbort.abort());
                }, STREAM_AUTH_RECHECK_MS);

                timer.unref();

                try {
                    for await (const change of watchDeploymentChanges(db, {
                        signal: AbortSignal.any([streamSignal, authAbort.signal]),
                        includeLogs: false,
                    })) {
                        if (apiKey || Date.now() - lastAuthCheck >= STREAM_AUTH_RECHECK_MS) {
                            await checkAuth();

                            if (authAbort.signal.aborted) return;
                        }

                        if (change.clusterId === null) {
                            yield { deploymentId: null };
                            continue;
                        }

                        if (!owned.has(change.clusterId)) {
                            const [cluster] = await db
                                .select({ id: clusters.id })
                                .from(clusters)
                                .where(
                                    and(
                                        eq(clusters.id, change.clusterId),
                                        eq(clusters.organizationId, organizationId),
                                    ),
                                );

                            if (owned.size >= MAX_OWNED_CLUSTER_CACHE)
                                owned.delete(owned.keys().next().value!);

                            owned.set(change.clusterId, cluster !== undefined);
                        }

                        if (owned.get(change.clusterId))
                            yield { deploymentId: change.deploymentId };
                    }
                } finally {
                    clearInterval(timer);
                }
            }, signal),
        ),

    listDeployments: organizationProcedure
        .meta(scope("clusters", "read", { orgWideOnly: true }))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(50))),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const cluster = await requireOrgCluster(db, organizationId, input.clusterId);
            const sandboxNames = ["ProvisionSandbox", "DestroySandbox"];

            const resourceFilter = allowedEnvironmentColumns(
                accessFor(access.grants, { domain: "resources", action: "read" }),
                resources.projectId,
                resources.environmentId,
            );

            const sandboxFilter = allowedEnvironmentColumns(
                accessFor(access.grants, { domain: "sandboxes", action: "read" }),
                resources.projectId,
                resources.environmentId,
            );

            const visibility =
                resourceFilter || sandboxFilter
                    ? or(
                          isNull(deployments.resourceId),
                          isNull(resources.id),
                          and(inArray(deployments.name, sandboxNames), sandboxFilter ?? sql`true`),
                          and(
                              notInArray(deployments.name, sandboxNames),
                              resourceFilter ?? sql`true`,
                          ),
                      )
                    : undefined;

            const rows = await listDeployments(db, cluster.id, input.limit ?? 20, visibility);

            return rows.map(({ projectId, environmentId, ...row }) =>
                hideDeploymentValues(access, row, { projectId, environmentId }),
            );
        }),

    getDeployment: organizationProcedure
        .meta(scope("resources", "read"))
        .input(v.object({ deploymentId: v.pipe(v.string(), v.uuid()) }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const key = `deployment:${input.deploymentId}`;

            // Terminal deployments are immutable, so a cached copy stays valid.

            const cached =
                await cache.getItem<Awaited<ReturnType<typeof getDeploymentWithLogs>>>(key);

            if (cached && isTerminalStatus(cached.status)) {
                await requireOrgCluster(db, organizationId, cached.clusterId);
                await assertDeploymentAccess(db, access, cached.resourceId);

                const place = await deploymentPlace(db, cached.resourceId);

                return hideDeploymentValues(access, { ...cached, ...place }, place);
            }

            const deployment = await getDeploymentWithLogs(db, input.deploymentId);

            if (!deployment) throw new ORPCError("NOT_FOUND", { message: "Deployment not found." });
            await requireOrgCluster(db, organizationId, deployment.clusterId);
            await assertDeploymentAccess(db, access, deployment.resourceId);

            if (isTerminalStatus(deployment.status)) await cache.setItem(key, deployment);

            return hideDeploymentValues(access, deployment, deployment);
        }),

    cancelDeployment: organizationProcedure
        .meta(scope("resources", "deploy"))
        .meta(audit("deployment.cancel", "deployment"))
        .input(v.object({ deploymentId: v.pipe(v.string(), v.uuid()) }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const [deployment] = await db
                .select({
                    id: deployments.id,
                    clusterId: deployments.clusterId,
                    name: deployments.name,
                    resourceId: deployments.resourceId,
                    jobId: deployments.jobId,
                })
                .from(deployments)
                .where(eq(deployments.id, input.deploymentId))
                .limit(1);

            if (!deployment) throw new ORPCError("NOT_FOUND", { message: "Deployment not found." });
            await requireOrgCluster(db, organizationId, deployment.clusterId);
            await assertJobAccess(db, access, deployment);
            // Freeze first so a concurrent worker cannot overwrite cancellation.
            const cancelled = await cancelDeploymentRow(db, deployment.id);

            if (!cancelled) {
                throw new ORPCError("CONFLICT", { message: "This deployment already settled." });
            }

            const job =
                deployment.name === "ProvisionCluster" ||
                deployment.name === "AddMachine" ||
                deployment.name === "ProvisionSandbox" ||
                deployment.name === "DestroySandbox"
                    ? deployment.name
                    : deployment.resourceId
                      ? "DeployResource"
                      : "InitializeCluster";

            await cancelDeploymentJob(deployment.jobId, job);

            // Settled as failed, so it can be retried or destroyed rather than stay in progress.
            if ((job === "ProvisionSandbox" || job === "DestroySandbox") && deployment.resourceId)
                await markSandboxFailed(db, deployment.resourceId, job);

            if (job === "InitializeCluster")
                await db
                    .update(clusters)
                    .set({
                        initializationStatus: "failed",
                        initializationError: "Initialization was cancelled.",
                    })
                    .where(
                        and(
                            eq(clusters.id, deployment.clusterId),
                            isNull(clusters.initializedAt),
                            inArray(clusters.initializationStatus, [
                                "queued",
                                "running",
                                "retrying",
                            ]),
                        ),
                    );

            return { id: cancelled.id, status: "cancelled" as const };
        }),

    deleteDeployment: organizationProcedure
        .meta(scope("resources", "deploy"))
        .meta(audit("deployment.delete", "deployment"))
        .input(v.object({ deploymentId: v.pipe(v.string(), v.uuid()) }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const [deployment] = await db
                .select({
                    clusterId: deployments.clusterId,
                    resourceId: deployments.resourceId,
                    name: deployments.name,
                    status: deployments.status,
                })
                .from(deployments)
                .where(eq(deployments.id, input.deploymentId));

            if (!deployment) throw new ORPCError("NOT_FOUND", { message: "Deployment not found." });
            await requireOrgCluster(db, organizationId, deployment.clusterId);
            await assertJobAccess(db, access, deployment);

            // The running services carry this deploy's names and env, which built-in variables,
            // drafts and removal read back; without it they'd read an older deploy's instead.
            if (
                deployment.resourceId &&
                deployment.name === "DeployResource" &&
                deployment.status === "ready"
            ) {
                const [live] = await db
                    .select({ id: deployments.id })
                    .from(deployments)
                    .where(
                        and(
                            eq(deployments.resourceId, deployment.resourceId),
                            eq(deployments.name, "DeployResource"),
                            eq(deployments.status, "ready"),
                        ),
                    )
                    .orderBy(...liveDeploymentFirst)
                    .limit(1);

                if (live?.id === input.deploymentId)
                    throw new ORPCError("CONFLICT", {
                        message:
                            "This is the deployment the resource runs. Deploy again before removing it.",
                    });
            }

            const deleted = await deleteSettledDeployment(db, input.deploymentId);

            if (!deleted) {
                throw new ORPCError("CONFLICT", {
                    message: "Cancel this deployment before deleting it.",
                });
            }

            await cache.removeItem(`deployment:${input.deploymentId}`);

            return { id: deleted.id };
        }),

    listAllDeployments: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.optional(
                v.object({
                    status: v.optional(
                        v.picklist(["queued", "running", "ready", "failed", "cancelled"]),
                    ),
                    limit: v.optional(
                        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
                    ),
                    offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
                    resourceId: v.optional(v.pipe(v.string(), v.uuid())),
                    projectId: v.optional(v.pipe(v.string(), v.uuid())),
                }),
            ),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const limit = input?.limit ?? 25;
            const offset = input?.offset ?? 0;

            const where = and(
                eq(clusters.organizationId, organizationId),
                allowedEnvironmentColumns(access, resources.projectId, resources.environmentId),
                input?.status ? eq(deployments.status, input.status) : undefined,
                input?.resourceId ? eq(deployments.resourceId, input.resourceId) : undefined,
                input?.projectId ? eq(resources.projectId, input.projectId) : undefined,
            );

            const items = await db
                .select({
                    id: deployments.id,
                    clusterId: deployments.clusterId,
                    clusterName: clusters.name,
                    name: deployments.name,
                    status: deployments.status,
                    spec: deployments.spec,
                    metadata: deployments.metadata,
                    error: deployments.error,
                    createdAt: deployments.createdAt,
                    updatedAt: deployments.updatedAt,
                    finishedAt: deployments.finishedAt,
                    resourceId: deployments.resourceId,
                    resourceName: resources.name,
                    resourceIcon: resources.icon,
                    projectId: projects.id,
                    projectName: projects.name,
                    environmentId: resources.environmentId,
                    env: resourceDeploymentInputs.env,
                })
                .from(deployments)
                .innerJoin(clusters, eq(deployments.clusterId, clusters.id))
                .leftJoin(resources, eq(deployments.resourceId, resources.id))
                .leftJoin(projects, eq(resources.projectId, projects.id))
                .leftJoin(
                    resourceDeploymentInputs,
                    eq(resourceDeploymentInputs.deploymentId, deployments.id),
                )
                .where(where)
                .orderBy(desc(deployments.createdAt))
                .limit(limit)
                .offset(offset);

            const [row] = await db
                .select({ count: sql<number>`count(*)::int` })
                .from(deployments)
                .innerJoin(clusters, eq(deployments.clusterId, clusters.id))
                .leftJoin(resources, eq(deployments.resourceId, resources.id))
                .where(where);

            // The Variables never leave the server; only the images they resolve do.
            return {
                items: items.map(({ env, ...item }) => {
                    const visible = hideDeploymentValues(access, item, item);

                    return {
                        ...visible,
                        images:
                            visible.metadata?.images ??
                            deployedImages(
                                visible.spec,
                                visible === item ? env : hideEnvValues(env ?? ""),
                            ),
                    };
                }),
                total: row?.count ?? 0,
            };
        }),
};
