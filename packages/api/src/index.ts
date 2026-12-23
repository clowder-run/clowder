import { UnreadableVariablesError } from "@clowder/uncloud/compose";
import { ORPCError, os } from "@orpc/server";

import { kubernetesCredentials } from "@clowder/db/clusters";
import { loadMemberGrants } from "@clowder/db/member-grants";
import {
    clusters,
    kubernetesClusters,
    projects,
    resources,
    type KubernetesCapability,
    type KubernetesDistribution,
} from "@clowder/db/schema/index";
import { missingCapabilityMessage } from "@clowder/kubernetes/check";
import { kubernetesClient, type KubernetesClient } from "@clowder/kubernetes/client";
import { hasSidecar, UcApiError, ucClient, type SidecarColumns } from "@clowder/uncloud";
import { and, eq } from "drizzle-orm";

import { runAudited } from "./audit";
import type { Context } from "./context";
import { apiKeyGrants } from "./grants";
import { hideResourceValues } from "./secrets";
import { editableResource } from "./routers/resources/access";
import {
    accessFor,
    assertEnvironmentAccess,
    assertScope,
    enforceTargetInput,
    getScopeMeta,
} from "./scopes";

export const o = os.$context<Context>();

export const publicProcedure = o;

export const requireAuth = o.middleware(async ({ context, next }) => {
    if (!context.session?.user) {
        throw new ORPCError("UNAUTHORIZED", {
            message: context.apiKey ? "This action requires a signed-in user." : undefined,
        });
    }

    return next({
        context: {
            session: context.session,
        },
    });
});

/**
 * Resolves the caller's organization and what they may do in it. Middlewares are built from this:
 * oRPC runs a builder's own middlewares again inside each one, so building them from
 * `organizationProcedure` would record every call twice.
 */
export const organizationBase = publicProcedure.use(async ({ context, next, procedure }) => {
    const { session } = context;
    const meta = context.skipScopeCheck ? null : getScopeMeta(procedure);

    if (context.apiKeyExpired) {
        throw new ORPCError("UNAUTHORIZED", { message: "This API key has expired." });
    }

    if (context.apiKey)
        return next({
            context: {
                organizationId: context.apiKey.organizationId,
                access: accessFor(apiKeyGrants(context.apiKey), meta),
            },
        });

    if (!session?.user) {
        throw new ORPCError("UNAUTHORIZED");
    }

    const organizationId = session.session.activeOrganizationId;

    const grants = organizationId
        ? await loadMemberGrants(context.db, session.user.id, organizationId)
        : null;

    if (!organizationId || !grants) {
        throw new ORPCError("FORBIDDEN", { message: "Select an organization you belong to." });
    }

    return next({ context: { organizationId, access: accessFor(grants, meta) } });
});

/**
 * Calls to a procedure tagged with `audit` (./audit.ts) are recorded in the audit log,
 * and every call is checked against the procedure's `scope` and project/environment targets.
 */
export const organizationProcedure = organizationBase
    .use(({ context, next, procedure }, input) =>
        runAudited(context, context.organizationId, procedure, input, () => next()),
    )
    .use(async ({ context, next, procedure }, input) => {
        if (context.skipScopeCheck) return next();

        const meta = getScopeMeta(procedure);

        if (meta === undefined)
            throw new ORPCError("FORBIDDEN", { message: "No permission covers this action." });

        if (meta) assertScope(context.access.grants, meta);

        enforceTargetInput(context.access, procedure, input);

        const result = await Promise.resolve(next()).catch((error) => {
            if (!(error instanceof UnreadableVariablesError)) throw error;
            throw new ORPCError("PRECONDITION_FAILED", { message: error.message, cause: error });
        });

        // Most edits return the resource they changed, whole.
        return { ...result, output: hideResourceValues(context.access, result.output) };
    });

/** For Uncloud-only features, which need the sidecar Kubernetes clusters don't have. */
export function uncloudOnly() {
    return new ORPCError("PRECONDITION_FAILED", {
        message: "This isn't available on Kubernetes clusters.",
    });
}

/**
 * For features that need an optional capability of a Kubernetes cluster. Null capabilities mean
 * the cluster hasn't been checked since they were added, which counts as missing.
 */
export function capabilityMissing(
    capabilities: Record<KubernetesCapability, boolean> | null,
    capability: KubernetesCapability,
) {
    if (capabilities?.[capability]) return;

    throw new ORPCError("PRECONDITION_FAILED", {
        message: missingCapabilityMessage(capability),
    });
}

/** The cluster's Uncloud API, or null on a Kubernetes cluster. */
export function clusterUc(cluster: SidecarColumns) {
    if (!hasSidecar(cluster)) return null;

    return ucClient(cluster.sidecarUrl, {
        token: cluster.sidecarToken,
        certificate: cluster.sidecarCertificate,
    });
}

/** The cluster's Uncloud API; Kubernetes clusters have no sidecar to call. */
export function uncloudClient(cluster: SidecarColumns) {
    const uc = clusterUc(cluster);

    if (!uc) throw uncloudOnly();

    return uc;
}

/** An organization's cluster that has finished setting up. */
export async function readyCluster(
    db: Pick<Context["db"], "select">,
    organizationId: string,
    clusterId: string,
) {
    const [cluster] = await db
        .select({
            kind: clusters.kind,
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
            provisioning: clusters.provisioning,
            capabilities: kubernetesClusters.capabilities,
            distribution: kubernetesClusters.distribution,
        })
        .from(clusters)
        .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
        .where(and(eq(clusters.id, clusterId), eq(clusters.organizationId, organizationId)))
        .limit(1);

    if (!cluster) {
        throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });
    }

    // Its sidecar doesn't exist until setup finishes.
    if (cluster.provisioning)
        throw new ORPCError("PRECONDITION_FAILED", {
            message: "This cluster is still being set up.",
        });

    return cluster;
}

export type ClusterTarget =
    | { uc: ReturnType<typeof uncloudClient> }
    | {
          kubernetes: KubernetesClient;
          capabilities: Record<KubernetesCapability, boolean> | null;
          distribution: KubernetesDistribution | null;
      };

/** The cluster's API for features both kinds have: its sidecar, or its Kubernetes API server. */
export const clusterMiddleware = organizationBase.middleware(
    async ({ context: { db, organizationId }, next }, input: { clusterId: string }) => {
        const cluster = await readyCluster(db, organizationId, input.clusterId);
        let target: ClusterTarget;

        if (cluster.kind === "kubernetes") {
            const credentials = await kubernetesCredentials(db, input.clusterId);

            if (!credentials) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            target = {
                kubernetes: kubernetesClient(credentials),
                capabilities: cluster.capabilities,
                distribution: cluster.distribution,
            };
        } else target = { uc: uncloudClient(cluster) };

        return next({ context: { target } });
    },
);

export const uncloudMiddleware = organizationBase.middleware(
    async ({ context: { db, organizationId }, next }, input: { clusterId: string }) => {
        const cluster = await readyCluster(db, organizationId, input.clusterId);

        try {
            return await next({ context: { uc: uncloudClient(cluster) } });
        } catch (error) {
            if (error instanceof UcApiError && error.status === 0)
                throw new ORPCError("BAD_GATEWAY", { message: error.message, cause: error });

            if (error instanceof UcApiError && (error.status === 401 || error.status === 403))
                throw new ORPCError("BAD_GATEWAY", {
                    message: "The sidecar rejected the cluster's token.",
                    cause: error,
                });

            if (error instanceof Error && error.name === "TimeoutError")
                throw new ORPCError("GATEWAY_TIMEOUT", {
                    message: "The sidecar didn't answer in time.",
                    cause: error,
                });

            throw error;
        }
    },
);

// Resources Clowder manages itself, like the monitoring stack, are readable but never writable here.
function resourceAccess(allowManagedRead: boolean) {
    return organizationBase.middleware(
        async (
            { context, next },
            input: { projectId: string; resourceId: string; clusterId?: string },
        ) => {
            const { db, organizationId } = context;

            const [project] = await db
                .select({ id: projects.id })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .where(
                    and(
                        eq(projects.id, input.projectId),
                        input.clusterId === undefined
                            ? undefined
                            : eq(projects.clusterId, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!project) {
                throw new ORPCError("NOT_FOUND", { message: "Project not found." });
            }

            const [resource] = await db
                .select()
                .from(resources)
                .where(
                    and(
                        eq(resources.id, input.resourceId),
                        eq(resources.projectId, input.projectId),
                        allowManagedRead ? undefined : editableResource,
                    ),
                )
                .limit(1);

            if (!resource) {
                throw new ORPCError("NOT_FOUND", { message: "Resource not found." });
            }

            if (!context.skipScopeCheck)
                assertEnvironmentAccess(context.access, resource.projectId, resource.environmentId);

            return next({ context: { resource } });
        },
    );
}

export const resourceMiddleware = resourceAccess(false);

export const resourceReadMiddleware = resourceAccess(true);
