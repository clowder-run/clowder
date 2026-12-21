import { ORPCError } from "@orpc/server";
import { projects, resources } from "@clowder/db/schema/index";
import { missingCapabilityMessage } from "@clowder/kubernetes/check";
import { KubernetesApiError } from "@clowder/kubernetes/client";
import { importedWorkload, listClusterWorkloads } from "@clowder/kubernetes/workloads";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";
import { capabilityMissing, clusterMiddleware, organizationProcedure } from "../..";
import { scope } from "../../scopes";

export const workloadsRouter = {
    /**
     * The workloads on a Kubernetes cluster that Clowder didn't deploy, for importing them onto a
     * canvas, each with the project it's already imported into.
     */
    listWorkloads: organizationProcedure
        // It reads every namespace and names projects across the organization.
        .meta(scope("clusters", "read", { orgWideOnly: true }))
        .input(v.object({ clusterId: v.pipe(v.string(), v.uuid()) }))
        .use(clusterMiddleware)
        .handler(async ({ context: { db, target }, input }) => {
            if ("uc" in target)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "Only Kubernetes clusters have workloads to import.",
                });

            capabilityMissing(target.capabilities, "workloads");

            const workloads = await listClusterWorkloads(
                target.kubernetes,
                AbortSignal.timeout(15_000),
            ).catch((error) => {
                // The capability was checked when the page loaded; the role can change since.
                if (error instanceof KubernetesApiError && error.status === 403)
                    throw new ORPCError("PRECONDITION_FAILED", {
                        message: missingCapabilityMessage("workloads"),
                    });

                throw error;
            });

            const imported = await db
                .select({ spec: resources.spec, projectId: projects.id, project: projects.name })
                .from(resources)
                .innerJoin(projects, eq(resources.projectId, projects.id))
                .where(and(eq(projects.clusterId, input.clusterId), eq(resources.imported, true)));

            const where = new Map(
                imported.flatMap(({ spec, projectId, project }) => {
                    const workload = importedWorkload(spec);

                    return workload
                        ? [
                              [
                                  `${workload.namespace}/${workload.kind}/${workload.name}`,
                                  { projectId, project },
                              ] as const,
                          ]
                        : [];
                }),
            );

            return workloads.map((workload) => ({
                ...workload,
                importedInto:
                    where.get(`${workload.namespace}/${workload.kind}/${workload.name}`) ?? null,
            }));
        }),
};
