import { ORPCError } from "@orpc/server";
import {
    environments,
    kubernetesClusters,
    projects,
    type KubernetesCapability,
} from "@clowder/db/schema/index";
import { missingCapabilityMessage } from "@clowder/kubernetes/check";
import { KubernetesApiError } from "@clowder/kubernetes/client";
import {
    admittingListeners,
    listGateways,
    namespaceLabels,
    resourceRoutes,
} from "@clowder/kubernetes/gateways";
import { ingressClasses, resourceIngresses } from "@clowder/kubernetes/ingresses";
import { namespaceOf } from "../../environment-kind";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";
import { audit } from "../../audit";
import {
    capabilityMissing,
    clusterMiddleware,
    organizationProcedure,
    resourceReadMiddleware,
    type ClusterTarget,
} from "../..";
import { assertEnvironmentAccess, scope } from "../../scopes";

const id = v.pipe(v.string(), v.uuid());

/** The Kubernetes API of a cluster target; Uncloud routes through Caddy, not Gateways. */
function kubernetesOnly(target: ClusterTarget) {
    if ("uc" in target)
        throw new ORPCError("PRECONDITION_FAILED", {
            message: "Uncloud clusters route domains through Caddy, not Gateways.",
        });

    return target;
}

/** Maps a failed request to an API error; a 403 means the token lacks `capability`'s rule. */
function unreachable(capability: KubernetesCapability) {
    return (error: Error): never => {
        // A token from before the rule, on a cluster whose stored capabilities predate it.
        if (error instanceof KubernetesApiError && error.status === 403)
            throw new ORPCError("PRECONDITION_FAILED", {
                message: missingCapabilityMessage(capability),
            });

        throw new ORPCError("BAD_GATEWAY", {
            message: `Could not reach the Kubernetes cluster: ${error.message}`,
        });
    };
}

export const gatewaysRouter = {
    /**
     * The cluster's Gateways with their listeners and addresses, and its default one. With a
     * project, only the Gateways that take HTTPRoutes from its environment's namespace (production's
     * without `environmentId`).
     */
    listGateways: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(
            v.object({ clusterId: id, projectId: v.optional(id), environmentId: v.optional(id) }),
        )
        .use(clusterMiddleware)
        .handler(async ({ context: { access, db, target }, input, signal }) => {
            if (input.projectId)
                assertEnvironmentAccess(
                    access,
                    input.projectId,
                    input.environmentId ?? input.projectId,
                );
            const { kubernetes, capabilities } = kubernetesOnly(target);

            capabilityMissing(capabilities, "gateways");

            const [cluster] = await db
                .select({ defaultGateway: kubernetesClusters.defaultGateway })
                .from(kubernetesClusters)
                .where(eq(kubernetesClusters.clusterId, input.clusterId));

            if (input.projectId) {
                const [project] = await db
                    .select({ id: projects.id })
                    .from(projects)
                    .innerJoin(environments, eq(environments.projectId, projects.id))
                    .where(
                        and(
                            eq(projects.id, input.projectId),
                            eq(projects.clusterId, input.clusterId),
                            eq(environments.id, input.environmentId ?? input.projectId),
                        ),
                    );

                if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });
            }

            const namespace = input.projectId
                ? await namespaceOf(db, input.environmentId ?? input.projectId)
                : null;

            const gateways = await listGateways(kubernetes, signal).catch(unreachable("gateways"));

            // Only a `Selector` listener reads the namespace's labels.
            const selects = gateways.some((gateway) =>
                gateway.spec.listeners.some(
                    ({ allowedRoutes }) => allowedRoutes.namespaces.from === "Selector",
                ),
            );

            const labels: Record<string, string> =
                namespace && selects
                    ? await namespaceLabels(kubernetes, namespace, signal).catch(
                          unreachable("gateways"),
                      )
                    : {};

            return {
                defaultGateway: cluster?.defaultGateway ?? null,
                gateways: gateways.flatMap((gateway) => {
                    // Only the listeners that take the project's routes, so the hostnames they
                    // serve say which domains the Gateway can route for it.
                    const listeners =
                        namespace === null
                            ? gateway.spec.listeners
                            : admittingListeners(gateway, namespace, labels);

                    return listeners.length
                        ? [
                              {
                                  id: `${gateway.metadata.namespace}/${gateway.metadata.name}`,
                                  name: gateway.metadata.name,
                                  namespace: gateway.metadata.namespace,
                                  listeners: listeners.map(({ protocol, port, hostname }) => ({
                                      protocol,
                                      port,
                                      hostname: hostname ?? null,
                                  })),
                                  addresses: gateway.status.addresses,
                              },
                          ]
                        : [];
                }),
            };
        }),

    /** Sets the Gateway new HTTPRoutes attach to by default, as `namespace/name`, or clears it. */
    setDefaultGateway: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.set_default_gateway", "cluster", ["gateway"]))
        .input(
            v.object({
                clusterId: id,
                gateway: v.nullable(v.pipe(v.string(), v.regex(/^[a-z0-9.-]+\/[a-z0-9.-]+$/u))),
            }),
        )
        .use(clusterMiddleware)
        .handler(async ({ context: { db, target }, input }) => {
            kubernetesOnly(target);

            await db
                .update(kubernetesClusters)
                .set({ defaultGateway: input.gateway })
                .where(eq(kubernetesClusters.clusterId, input.clusterId));
        }),

    /** The cluster's IngressClasses, for Ingresses when no Gateway takes a project's routes. */
    listIngressClasses: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(v.object({ clusterId: id }))
        .use(clusterMiddleware)
        .handler(({ context: { target }, signal }) => {
            const { kubernetes, capabilities } = kubernetesOnly(target);

            capabilityMissing(capabilities, "ingress");

            return ingressClasses(kubernetes, signal).catch(unreachable("ingress"));
        }),

    /**
     * What the Gateways' controllers report on the HTTPRoutes a resource deployed, and the hosts
     * and published address of its Ingresses.
     */
    getRouteStatus: organizationProcedure
        .meta(scope("resources", "read"))
        .input(v.object({ clusterId: id, projectId: id, resourceId: id }))
        .use(clusterMiddleware)
        .use(resourceReadMiddleware)
        .handler(async ({ context: { db, resource, target }, signal }) => {
            const { kubernetes } = kubernetesOnly(target);
            const namespace = await namespaceOf(db, resource.environmentId);

            const [routes, ingresses] = await Promise.all([
                resourceRoutes(kubernetes, namespace, resource.id, signal),
                resourceIngresses(kubernetes, namespace, resource.id, signal),
            ]).catch(unreachable("gateways"));

            return { routes, ingresses };
        }),
};
