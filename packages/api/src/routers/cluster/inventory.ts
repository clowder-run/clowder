import { ORPCError } from "@orpc/server";
import { kubernetesCredentials } from "@clowder/db/clusters";
import { environments, projects } from "@clowder/db/schema/index";
import {
    clusterNodes,
    clusterPods,
    isCurrent,
    namespacePods,
    podReason,
    podState,
} from "@clowder/kubernetes/inventory";
import { environmentNamespace } from "@clowder/kubernetes/manifests";
import type { Pod } from "@clowder/kubernetes/pods";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";
import { clusterMiddleware, organizationProcedure } from "../..";
import { accessFor, allowedEnvironmentColumns, scope } from "../../scopes";
import { canReadSecrets } from "../../secrets";
import { isShippedAccount } from "./namespaces";

/** How many of the pods run, are still starting and are failing. */
function tally(pods: Pod[]) {
    const count = (state: string) => pods.filter((pod) => podState(pod) === state).length;

    return { running: count("running"), pending: count("pending"), failing: count("failing") };
}

export const inventoryRouter = {
    /** A Kubernetes cluster's nodes, and the pods in the namespaces of the environments the caller sees. */
    getKubernetesInventory: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(v.object({ clusterId: v.pipe(v.string(), v.uuid()) }))
        .use(clusterMiddleware)
        .handler(async ({ context: { access, db, target }, input, signal }) => {
            if ("uc" in target)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "This isn't a Kubernetes cluster.",
                });

            const client = target.kubernetes;

            const owners = await db
                .select({
                    id: environments.id,
                    namespace: environments.namespace,
                    project: projects.name,
                    projectId: projects.id,
                    environment: environments.name,
                })
                .from(environments)
                .innerJoin(projects, eq(projects.id, environments.projectId))
                .where(
                    and(
                        eq(projects.clusterId, input.clusterId),
                        allowedEnvironmentColumns(
                            accessFor(access.grants, { domain: "resources", action: "read" }),
                            projects.id,
                            environments.id,
                        ),
                    ),
                );

            const all = await clusterPods(client, signal);

            const namespaces = await Promise.all(
                owners.map(async (owner) => {
                    const name = environmentNamespace(owner.id, owner.namespace);

                    const pods = all
                        ? all.filter((pod) => pod.metadata.namespace === name)
                        : await namespacePods(client, name, signal);

                    return { ...owner, name, pods: pods?.filter(isCurrent) ?? null };
                }),
            );

            const credentials = await kubernetesCredentials(db, input.clusterId);

            return {
                nodes: await clusterNodes(client, all, signal),
                /** Whether `clowder.yaml` is what grants the token its access. */
                shippedAccount: credentials !== undefined && isShippedAccount(credentials.token),
                pods: tally(namespaces.flatMap(({ pods }) => pods ?? [])),
                namespaces: namespaces.map(
                    ({ id, pods, name, project, projectId, environment }) => ({
                        name,
                        project,
                        projectId,
                        environment,
                        environmentId: id,
                        // Null when the token can't list them.
                        pods: pods && tally(pods),
                    }),
                ),
                // Pods that aren't running, with why: what someone opening this page looks for.
                problems: namespaces.flatMap(({ name, id, projectId, pods: own }) => {
                    const values = canReadSecrets(access, { projectId, environmentId: id });

                    return (own ?? []).flatMap((pod) =>
                        podState(pod) === "running"
                            ? []
                            : [
                                  {
                                      name: pod.metadata.name,
                                      namespace: name,
                                      reason: podReason(pod, values),
                                      restarts: [
                                          ...(pod.status.initContainerStatuses ?? []),
                                          ...pod.status.containerStatuses,
                                      ].reduce(
                                          (total, status) => total + (status.restartCount ?? 0),
                                          0,
                                      ),
                                      startedAt: pod.status.startTime ?? null,
                                  },
                              ],
                    );
                }),
            };
        }),
};
