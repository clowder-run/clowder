import { newestDeploymentFirst } from "@clowder/db/deployments";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { clusterBuilders } from "@clowder/db/builders";
import { ensureInternalProject } from "@clowder/db/initialization";
import { builders, clusters, deployments, resources } from "@clowder/db/schema/index";
import { resourceSlug } from "@clowder/db/slug";
import { unwrap } from "@clowder/uncloud";
import { builderCompose, builderSettings, updateBuilderCompose } from "@clowder/uncloud/builder";
import { prefixName, resourceComposePrefix } from "@clowder/uncloud/compose";
import { queueResourceDeployment } from "@clowder/workflows/runtime";
import { and, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure, uncloudClient, uncloudMiddleware } from "../..";
import { scope } from "../../scopes";
import { insertResourceDeployment } from "../../resources/deployment";
import { assertVolumesReachable, removeResources } from "../../resources/removal";
import { runtimeName } from "../sandboxes";
import { deleteDockerVolume } from "../volumes";

const id = v.pipe(v.string(), v.uuid());

const builderInput = { clusterId: id, builderId: id };

const settings = {
    // Empty uses Docker's default runtime.
    runtime: v.optional(runtimeName, ""),
    cacheGb: v.optional(
        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000, "Keep at most 1000 GB.")),
        10,
    ),
};

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** The cluster's builder, with its resource locked. Call after `uncloudMiddleware`. */
async function lockBuilder(tx: Transaction, input: { clusterId: string; builderId: string }) {
    const [row] = await tx
        .select({ builder: builders, resource: resources })
        .from(builders)
        .innerJoin(resources, eq(resources.id, builders.resourceId))
        .where(
            and(eq(builders.resourceId, input.builderId), eq(builders.clusterId, input.clusterId)),
        )
        .for("update");

    if (!row) throw new ORPCError("NOT_FOUND", { message: "Builder not found." });

    return row;
}

/** Saves `draftSpec` as the builder's Compose file and queues a deployment of it. */
async function deployBuilder(
    tx: Transaction,
    builder: typeof builders.$inferSelect,
    draftSpec: string,
) {
    const [resource] = await tx
        .update(resources)
        .set({ draftSpec })
        .where(eq(resources.id, builder.resourceId))
        .returning();

    return insertResourceDeployment(tx, resource!, builder.clusterId, false, {
        source: "docker",
        trigger: "manual",
    });
}

export const buildersRouter = {
    /** The cluster's image builders, its default first, each with its latest deployment. */
    listBuilders: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(v.object({ clusterId: id }))
        .use(uncloudMiddleware)
        .handler(async ({ context: { db }, input }) => {
            const rows = await clusterBuilders(db, input.clusterId);

            const latest = await db
                .selectDistinctOn([deployments.resourceId], {
                    id: deployments.id,
                    resourceId: deployments.resourceId,
                    status: deployments.status,
                })
                .from(deployments)
                .where(
                    inArray(
                        deployments.resourceId,
                        rows.map((row) => row.id),
                    ),
                )
                .orderBy(deployments.resourceId, newestDeploymentFirst);

            return rows.map(({ id, name, projectId, machine, draftSpec, ...saved }, index) => {
                const deployment = latest.find((item) => item.resourceId === id);

                return {
                    id,
                    name,
                    projectId,
                    machine,
                    ...builderSettings(draftSpec, {
                        runtime: saved.runtime,
                        cacheGb: saved.cacheGb,
                    }),
                    isDefault: index === 0,
                    deployment: deployment
                        ? { id: deployment.id, status: deployment.status }
                        : null,
                };
            });
        }),

    createBuilder: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("builder.create", "builder", ["machine"]))
        .input(
            v.object({
                clusterId: id,
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                machine: v.string(),
                ...settings,
            }),
        )
        .use(uncloudMiddleware)
        .handler(async ({ context: { db, uc }, input }) => {
            const { items } = await unwrap(
                uc.GET("/api/v1/machines", { signal: AbortSignal.timeout(30_000) }),
            );

            if (!items.some(({ name }) => name === input.machine))
                throw new ORPCError("BAD_REQUEST", {
                    message: `This cluster has no machine named ${input.machine}.`,
                });

            const created = await db.transaction(async (tx) => {
                // Locked for `ensureInternalProject`.
                const [cluster] = await tx
                    .select({ id: clusters.id, name: clusters.name })
                    .from(clusters)
                    .where(eq(clusters.id, input.clusterId))
                    .for("update");

                if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

                const resourceId = randomUUID();
                const projectId = await ensureInternalProject(tx, cluster);

                await tx.insert(resources).values({
                    id: resourceId,
                    projectId,
                    environmentId: projectId,
                    name: input.name,
                    slug: resourceSlug(input.name),
                    type: "compose",
                });

                const [builder] = await tx
                    .insert(builders)
                    .values({
                        resourceId,
                        clusterId: input.clusterId,
                        machine: input.machine,
                        runtime: input.runtime || null,
                        cacheGb: input.cacheGb,
                    })
                    .returning();

                return {
                    id: resourceId,
                    deploymentId: await deployBuilder(tx, builder!, builderCompose(builder!)),
                };
            });

            // The deployment row is the durable outbox if enqueue is temporarily unavailable.
            await queueResourceDeployment(created.deploymentId).catch(() => {});

            return created;
        }),

    // Its machine stays fixed, because the cache lives there.
    updateBuilder: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("builder.update", "builder", ["cacheGb"]))
        .input(
            v.object({
                ...builderInput,
                ...settings,
                // Checked below when it changes: an edited Compose file may hold an expression.
                runtime: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(1024)), ""),
            }),
        )
        .use(uncloudMiddleware)
        .handler(async ({ context: { db }, input }) => {
            const deploymentId = await db.transaction(async (tx) => {
                const { builder: saved, resource } = await lockBuilder(tx, input);
                const before = builderSettings(resource.draftSpec, saved);
                const after = { runtime: input.runtime || null, cacheGb: input.cacheGb };

                if (after.runtime !== before.runtime && !v.is(runtimeName, input.runtime))
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Enter a runtime name like kata or runsc.",
                    });

                let draftSpec: string;

                try {
                    draftSpec = updateBuilderCompose(resource.draftSpec ?? "", before, after);
                } catch (error) {
                    if (!(error instanceof TypeError)) throw error;

                    throw new ORPCError("BAD_REQUEST", { message: error.message, cause: error });
                }

                const [builder] = await tx
                    .update(builders)
                    .set(after)
                    .where(eq(builders.resourceId, input.builderId))
                    .returning();

                return deployBuilder(tx, builder!, draftSpec);
            });

            await queueResourceDeployment(deploymentId).catch(() => {});

            return { id: input.builderId, deploymentId };
        }),

    setDefaultBuilder: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("builder.set_default", "builder"))
        .input(v.object(builderInput))
        .use(uncloudMiddleware)
        .handler(async ({ context: { db }, input }) => {
            await db.transaction(async (tx) => {
                // Two requests at once would otherwise both see no default and clash on the index.
                await tx
                    .select({ id: clusters.id })
                    .from(clusters)
                    .where(eq(clusters.id, input.clusterId))
                    .for("update");
                await lockBuilder(tx, input);
                await tx
                    .update(builders)
                    .set({ isDefault: false })
                    .where(eq(builders.clusterId, input.clusterId));
                await tx
                    .update(builders)
                    .set({ isDefault: true })
                    .where(eq(builders.resourceId, input.builderId));
            });

            return { id: input.builderId };
        }),

    /** Removes the builder and its cache. Resources that picked it use the default one again. */
    removeBuilder: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("builder.delete", "builder"))
        .input(v.object(builderInput))
        .use(uncloudMiddleware)
        .handler(({ context: { db }, input }) =>
            db.transaction(async (tx) => {
                const { resource } = await lockBuilder(tx, input);

                const [cluster] = await tx
                    .select({
                        sidecarUrl: clusters.sidecarUrl,
                        sidecarToken: clusters.sidecarToken,
                        sidecarCertificate: clusters.sidecarCertificate,
                    })
                    .from(clusters)
                    .where(eq(clusters.id, input.clusterId));

                // Before BuildKit goes, so a refused delete leaves the builder running.
                await assertVolumesReachable(uncloudClient(cluster!));
                await removeResources(tx, input.clusterId, [resource]);
                await deleteDockerVolume({
                    ...cluster!,
                    name: prefixName("cache", resourceComposePrefix(resource)),
                });

                return { id: input.builderId };
            }),
        ),
};
