import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { kubernetesCredentials } from "@clowder/db/clusters";
import { clusters, kubernetesClusters, projects, resources } from "@clowder/db/schema/index";
import { missingCapabilityMessage } from "@clowder/kubernetes/check";
import { KubernetesApiError, kubernetesClient } from "@clowder/kubernetes/client";
import {
    IMPORTABLE_KINDS,
    importedWorkload,
    workloadSnapshot,
} from "@clowder/kubernetes/workloads";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";
import { audit } from "../../audit";
import { environmentIdInput, projectEnvironment } from "../../environments";
import { capabilityMissing, organizationProcedure } from "../..";

// A namespace or object name as Kubernetes allows them; the cluster says whether it exists.
const objectName = v.pipe(
    v.string(),
    v.maxLength(253),
    v.regex(/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/u, "Not a Kubernetes name."),
);

const workloadInput = v.object({
    namespace: objectName,
    kind: v.picklist(IMPORTABLE_KINDS.map(({ kind }) => kind)),
    name: objectName,
});

export const resourceImportRouter = {
    /**
     * Adds workloads Clowder didn't deploy to a project's canvas, read-only: each becomes a
     * manifests resource holding a snapshot of it, which Clowder never applies, changes or deletes.
     */
    importWorkloads: organizationProcedure
        .meta(audit("resource.import", "project", ["environmentId", "workloads"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                environmentId: environmentIdInput,
                workloads: v.pipe(v.array(workloadInput), v.minLength(1), v.maxLength(50)),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [project] = await db
                .select({
                    clusterId: projects.clusterId,
                    kind: clusters.kind,
                    capabilities: kubernetesClusters.capabilities,
                })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
                .where(
                    and(
                        eq(projects.id, input.projectId),
                        eq(clusters.organizationId, organizationId),
                        sql`${projects.isInternal} is not true`,
                    ),
                );

            if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

            if (project.kind !== "kubernetes")
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "Only projects on a Kubernetes cluster can import workloads.",
                });

            capabilityMissing(project.capabilities, "workloads");

            const environmentId = await projectEnvironment(
                db,
                input.projectId,
                input.environmentId,
            );

            const credentials = await kubernetesCredentials(db, project.clusterId);

            if (!credentials) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

            const client = kubernetesClient(credentials);

            const key = (namespace: string, kind: string, name: string) =>
                `${namespace}/${kind}/${name}`;

            const existing = await db
                .select({ spec: resources.spec })
                .from(resources)
                .where(
                    and(eq(resources.environmentId, environmentId), eq(resources.imported, true)),
                );

            const shown = new Set(
                existing.flatMap(({ spec }) => {
                    const workload = importedWorkload(spec);

                    return workload ? [key(workload.namespace, workload.kind, workload.name)] : [];
                }),
            );

            const rows: (typeof resources.$inferInsert)[] = [];

            for (const { namespace, kind, name } of input.workloads) {
                if (shown.has(key(namespace, kind, name))) continue;

                const spec = await workloadSnapshot(
                    client,
                    namespace,
                    kind,
                    name,
                    AbortSignal.timeout(15_000),
                ).catch((error) => {
                    if (error instanceof KubernetesApiError && error.status === 404)
                        throw new ORPCError("NOT_FOUND", {
                            message: `${kind}/${name} isn't in the namespace ${namespace}.`,
                        });

                    if (error instanceof KubernetesApiError && error.status === 403)
                        throw new ORPCError("PRECONDITION_FAILED", {
                            message: missingCapabilityMessage("workloads"),
                        });

                    // A workload Clowder deployed belongs to the project that deployed it.
                    if (error instanceof TypeError)
                        throw new ORPCError("BAD_REQUEST", { message: error.message });

                    throw error;
                });

                shown.add(key(namespace, kind, name));
                rows.push({
                    id: randomUUID(),
                    name,
                    description: `${kind} in ${namespace}`,
                    type: "manifests",
                    imported: true,
                    spec,
                    projectId: input.projectId,
                    environmentId,
                });
            }

            if (rows.length === 0) return { ids: [] };

            const created = await db.insert(resources).values(rows).returning({ id: resources.id });

            return { ids: created.map((row) => row.id) };
        }),
};
