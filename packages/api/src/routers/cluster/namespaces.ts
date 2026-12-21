import { ORPCError } from "@orpc/server";
import { setKubernetesClusterCheck } from "@clowder/db/clusters";
import { clusters, environments, kubernetesClusters, projects } from "@clowder/db/schema/index";
import { checkCluster } from "@clowder/kubernetes/check";
import type { KubernetesClient } from "@clowder/kubernetes/client";
import { and, eq, isNotNull } from "drizzle-orm";
import * as v from "valibot";
import { audit } from "../../audit";
import { lockNamespaces, namespaceName } from "../../environments";
import { clusterMiddleware, organizationProcedure } from "../..";
import { scope } from "../../scopes";

const id = v.pipe(v.string(), v.uuid());

export const namespacesInput = v.pipe(
    v.array(namespaceName),
    v.minLength(1),
    // Checked one after another, within the health check's 10 seconds.
    v.maxLength(20),
    v.transform((names) => [...new Set(names)]),
);

const claims = v.pipe(v.string(), v.parseJson(), v.object({ sub: v.string() }));

/** Whether the token is the ServiceAccount's in `clowder.yaml`, which the dashboard's commands bind. */
export function isShippedAccount(token: string) {
    const payload = Buffer.from(token.split(".")[1] ?? "", "base64url").toString();
    const { success, output } = v.safeParse(claims, payload);

    return success && output.sub === "system:serviceaccount:clowder-system:clowder";
}

/** `checkCluster`, refusing a token that can't deploy, or that `namespaces` doesn't limit. */
export async function checkAccess(client: KubernetesClient, namespaces: string[] | null) {
    const check = await checkCluster(client, AbortSignal.timeout(15_000), namespaces).catch(
        (error) => {
            const reason = error instanceof Error ? error.message : "it didn't answer";

            throw new ORPCError("BAD_REQUEST", {
                message: `Couldn't connect to the API server: ${reason}`,
            });
        },
    );

    if (check.missing.length)
        throw new ORPCError("BAD_REQUEST", {
            message: `The token can't ${check.missing.join(", ")}. ${
                namespaces
                    ? "Create the namespaces, run the command Clowder shows for them and try again."
                    : "Apply Clowder's ServiceAccount and use its token."
            }`,
        });

    if (namespaces && check.unlimited)
        throw new ORPCError("BAD_REQUEST", {
            message:
                "The token still reaches every namespace, likely from connecting this cluster before. Run `kubectl delete clusterrolebinding clowder` and try again. If that isn't it, `kubectl get clusterrolebindings -o wide` shows what else is bound to clowder-system/clowder.",
        });

    return check;
}

export const namespacesRouter = {
    /** The namespaces a Kubernetes cluster is limited to and what uses each; empty without a limit. */
    listNamespaces: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(v.object({ clusterId: id }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({ namespaces: kubernetesClusters.namespaces })
                .from(clusters)
                .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
                .where(
                    and(
                        eq(clusters.id, input.clusterId),
                        eq(clusters.organizationId, organizationId),
                    ),
                );

            if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            if (!cluster.namespaces) return [];

            const taken = await db
                .select({
                    namespace: environments.namespace,
                    project: projects.name,
                    environment: environments.name,
                })
                .from(environments)
                .innerJoin(projects, eq(projects.id, environments.projectId))
                .where(eq(projects.clusterId, input.clusterId));

            return cluster.namespaces.map((name) => {
                const user = taken.find(({ namespace }) => namespace === name);

                return { name, usedBy: user ? `${user.project} / ${user.environment}` : null };
            });
        }),

    /** Replaces the namespaces of a cluster limited to some, keeping those in use. */
    setNamespaces: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.set_namespaces", "cluster"))
        .input(v.object({ clusterId: id, namespaces: namespacesInput }))
        .use(clusterMiddleware)
        .handler(async ({ context: { db, target }, input: { clusterId, namespaces } }) => {
            const limited = await db.$count(
                kubernetesClusters,
                and(
                    eq(kubernetesClusters.clusterId, clusterId),
                    isNotNull(kubernetesClusters.namespaces),
                ),
            );

            if ("uc" in target || !limited)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "This cluster isn't limited to some namespaces.",
                });

            const check = await checkAccess(target.kubernetes, namespaces);

            await db.transaction(async (tx) => {
                await lockNamespaces(tx, clusterId);

                const taken = await tx
                    .select({ namespace: environments.namespace, project: projects.name })
                    .from(environments)
                    .innerJoin(projects, eq(projects.id, environments.projectId))
                    .where(eq(projects.clusterId, clusterId));

                const dropped = taken.find(
                    ({ namespace }) => namespace && !namespaces.includes(namespace),
                );

                if (dropped)
                    throw new ORPCError("CONFLICT", {
                        message: `"${dropped.project}" still uses the namespace "${dropped.namespace}".`,
                    });

                await tx
                    .update(kubernetesClusters)
                    .set({ namespaces })
                    .where(eq(kubernetesClusters.clusterId, clusterId));
            });

            await setKubernetesClusterCheck(
                db,
                clusterId,
                check.distribution,
                check.capabilities,
                check.failed,
                check.missing,
            );
        }),
};
