import { ORPCError } from "@orpc/server";
import {
    clusterMonitoring,
    clusters,
    deployments,
    environments,
    kubernetesClusters,
    projectFavorites,
    projects,
    resourceGroups,
    resources,
    s3Buckets,
    sandboxes,
    type CanvasLayout,
    type DeploymentStatus,
    type S3BucketStatus,
    type SandboxStatus,
} from "@clowder/db/schema/index";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { crashingResources } from "@clowder/workflows/crash-loops";
import { referencedResourceIds } from "@clowder/workflows/references";
import { activityRouter } from "./activity";
import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import {
    allowedEnvironmentColumns,
    allowedProjectsCondition,
    assertScope,
    assertWholeProjectAccess,
    canAccessEnvironment,
    scope,
} from "../../scopes";
import { canReadSecrets, hideSpecValues } from "../../secrets";
import { resourceEnv } from "@clowder/uncloud/compose";
import { composeServices, templateMatcher } from "../../project-graph";
import { remember } from "../../remember";
import { templates } from "../../templates";
import { databaseExporterEngine, databaseServerEngine } from "../../observability";
import { assertNamespaceFree, namespaceInput, removeAllResources } from "../../environments";

/** Served by apps/web/src/routes/resource-icons; the version changes with the icon. */
function resourceIconUrl(resourceId: string, version: string) {
    return `/resource-icons/${resourceId}?v=${version}`;
}

// Overviews refetch every minute per open tab and specs rarely change, so parse each one once.
const serviceImageCache = new Map<string, (string | undefined)[]>();

/**
 * Each service's image, or none for an empty or unreadable spec. Without `readable`, as someone
 * its values are hidden from sees them.
 */
function serviceImages(compose: string | null, readable = true) {
    if (!compose?.trim()) return [];

    return remember(serviceImageCache, `${readable}:${compose}`, 1000, () => {
        try {
            return composeServices(readable ? compose : hideSpecValues(compose)).map(
                (service) => service.image,
            );
        } catch {
            return [];
        }
    });
}

type SummaryResource = {
    id: string;
    spec: string | null;
    draftSpec: string | null;
    settings: unknown;
};

/**
 * Whether the canvas folds this resource into a database card (see `foldExporters`): every
 * service exports one engine's metrics, and it references a server of that engine in the project.
 */
function foldsIntoDatabase(item: SummaryResource, siblings: SummaryResource[]) {
    const engines = new Set(
        serviceImages(item.draftSpec ?? item.spec).map(
            (image) => image && databaseExporterEngine(image),
        ),
    );

    const [engine] = engines;

    if (engines.size !== 1 || !engine) return false;

    let references: string[];

    try {
        references = referencedResourceIds(resourceEnv(item));
    } catch {
        // An unparseable `.env` draws no edge on the canvas either.
        return false;
    }

    return siblings.some(
        (other) =>
            other.id !== item.id &&
            references.includes(other.id) &&
            serviceImages(other.draftSpec ?? other.spec).some(
                (image) => image && databaseServerEngine(image) === engine,
            ),
    );
}

/** A bucket's reconcile state, as the deployment state the project card counts. */
const bucketDeploymentStatus: Record<S3BucketStatus, DeploymentStatus> = {
    provisioning: "running",
    deleting: "running",
    ready: "ready",
    failed: "failed",
};

/** The same for a sandbox; a stopped one stays deployed, like a stopped service. */
const sandboxDeploymentStatus: Record<SandboxStatus, DeploymentStatus> = {
    provisioning: "running",
    destroying: "running",
    running: "ready",
    stopped: "ready",
    failed: "failed",
};

export const projectsRouter = {
    listProjects: organizationProcedure
        .meta(scope("projects", "read"))
        .handler(({ context: { access, db, organizationId } }) =>
            db
                .select({
                    id: projects.id,
                    name: projects.name,
                    description: projects.description,
                    clusterId: projects.clusterId,
                    clusterKind: clusters.kind,
                    createdAt: projects.createdAt,
                    updatedAt: projects.updatedAt,
                    resourceCount: sql<number>`count(${resources.id})::int`,
                })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .leftJoin(
                    resources,
                    and(
                        eq(resources.projectId, projects.id),
                        allowedEnvironmentColumns(
                            access,
                            resources.projectId,
                            resources.environmentId,
                        ),
                    ),
                )
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        sql`${projects.isInternal} is not true`,
                        allowedProjectsCondition(access, projects.id),
                    ),
                )
                .groupBy(
                    projects.id,
                    projects.name,
                    projects.description,
                    projects.clusterId,
                    clusters.kind,
                    projects.createdAt,
                    projects.updatedAt,
                )
                .orderBy(asc(projects.createdAt)),
        ),

    getProject: organizationProcedure
        .meta(scope("projects", "read"))
        .input(v.object({ projectId: v.pipe(v.string(), v.uuid()) }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [row] = await db
                .select({
                    id: projects.id,
                    name: projects.name,
                    description: projects.description,
                    clusterId: projects.clusterId,
                    clusterName: clusters.name,
                    clusterKind: clusters.kind,
                    // Optional features of a Kubernetes cluster, which the canvas offers or hides.
                    clusterCapabilities: kubernetesClusters.capabilities,
                    createdAt: projects.createdAt,
                    updatedAt: projects.updatedAt,
                    isInternal: projects.isInternal,
                    canvasLayout: projects.canvasLayout,
                    // The monitoring stack Clowder versions itself; nothing else is locked.
                    managedResourceId: clusterMonitoring.resourceId,
                })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
                .leftJoin(clusterMonitoring, eq(clusterMonitoring.projectId, projects.id))
                .where(
                    and(
                        eq(projects.id, input.projectId),
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!row) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

            // Read with the row itself: a separate cache would serve another replica's stale
            // layout for its whole TTL and saves nothing over this primary-key lookup.
            const { clusterName, canvasLayout: storedLayout, ...project } = row;
            const canvasLayout: CanvasLayout = storedLayout ?? {};

            // Derived so existing clusters and cluster renames need no data migration.
            return project.isInternal
                ? {
                      ...project,
                      canvasLayout,
                      clusterName,
                      isInternal: true,
                      name: `${clusterName}-internal`,
                  }
                : { ...project, canvasLayout, clusterName, isInternal: false };
        }),

    ...activityRouter,

    setFavorite: organizationProcedure
        .meta(scope("projects", "read"))
        .input(v.object({ projectId: v.pipe(v.string(), v.uuid()), favorite: v.boolean() }))
        .handler(async ({ context: { db, organizationId, session }, input }) => {
            if (!session?.user)
                throw new ORPCError("UNAUTHORIZED", {
                    message: "Favorites belong to a signed-in user.",
                });

            const [project] = await db
                .select({ id: projects.id })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .where(
                    and(
                        eq(projects.id, input.projectId),
                        sql`${projects.isInternal} is not true`,
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

            if (input.favorite)
                await db
                    .insert(projectFavorites)
                    .values({ userId: session.user.id, projectId: project.id })
                    .onConflictDoNothing();
            else
                await db
                    .delete(projectFavorites)
                    .where(
                        and(
                            eq(projectFavorites.userId, session.user.id),
                            eq(projectFavorites.projectId, project.id),
                        ),
                    );

            return input;
        }),

    /** Buckets that failed and resources whose latest deployment did, newest first, for the sidebar's notifications. */
    listFailedResources: organizationProcedure
        .meta(scope("projects", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const latest = db
                .select({
                    name: deployments.name,
                    status: deployments.status,
                    createdAt: deployments.createdAt,
                })
                .from(deployments)
                .where(
                    and(
                        eq(deployments.resourceId, resources.id),
                        inArray(deployments.name, [
                            "DeployResource",
                            "ProvisionSandbox",
                            "DestroySandbox",
                        ]),
                    ),
                )
                .orderBy(desc(deployments.createdAt))
                .limit(1)
                .as("latest");

            const rows = await db
                .select({
                    id: resources.id,
                    name: resources.name,
                    projectId: projects.id,
                    projectName: projects.name,
                    environmentId: resources.environmentId,
                    /** The job that failed; null for a bucket. */
                    job: latest.name,
                    isBucket: sql<boolean>`${s3Buckets.resourceId} is not null`,
                    // Buckets are reconciled, not deployed, so a failed one has no date.
                    failedAt: latest.createdAt,
                })
                .from(resources)
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .leftJoin(s3Buckets, eq(s3Buckets.resourceId, resources.id))
                .leftJoinLateral(latest, sql`true`)
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        sql`${projects.isInternal} is not true`,
                        allowedProjectsCondition(access, projects.id),
                        sql`coalesce(${s3Buckets.status}, ${latest.status}) = 'failed'`,
                    ),
                )
                .orderBy(sql`${latest.createdAt} desc nulls last`);

            return rows.filter((row) =>
                canAccessEnvironment(access, row.projectId, row.environmentId),
            );
        }),

    /** Resources with a service that keeps restarting, for the sidebar's notifications. */
    listCrashingResources: organizationProcedure
        .meta(scope("resources", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const found = await db
                .select({ crashLoops: clusters.crashLoops })
                .from(clusters)
                .where(eq(clusters.organizationId, organizationId));

            const since = new Map(
                found.flatMap(({ crashLoops }) => [...crashingResources(crashLoops)]),
            );

            if (since.size === 0) return [];

            const rows = await db
                .select({
                    id: resources.id,
                    name: resources.name,
                    projectId: projects.id,
                    projectName: projects.name,
                    environmentId: resources.environmentId,
                })
                .from(resources)
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .where(
                    and(
                        inArray(resources.id, [...since.keys()]),
                        eq(clusters.organizationId, organizationId),
                        sql`${projects.isInternal} is not true`,
                        allowedProjectsCondition(access, projects.id),
                    ),
                )
                .orderBy(asc(resources.name));

            return rows.flatMap((row) =>
                canAccessEnvironment(access, row.projectId, row.environmentId)
                    ? [{ ...row, since: new Date(since.get(row.id)!) }]
                    : [],
            );
        }),

    listProjectOverviews: organizationProcedure
        .meta(scope("projects", "read"))
        .handler(async ({ context: { access, apiKey, db, organizationId, session } }) => {
            const rows = await db
                .select({
                    id: projects.id,
                    name: projects.name,
                    description: projects.description,
                    clusterId: projects.clusterId,
                    clusterName: clusters.name,
                    createdAt: projects.createdAt,
                    updatedAt: projects.updatedAt,
                })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        sql`${projects.isInternal} is not true`,
                        allowedProjectsCondition(access, projects.id),
                    ),
                )
                .orderBy(asc(projects.createdAt));

            if (rows.length === 0) return [];

            const projectIds = rows.map((row) => row.id);

            // Scoped to these projects' resources, so it reads a few index entries instead of
            // every deployment of every organization.
            const latest = db
                .selectDistinctOn([deployments.resourceId], {
                    resourceId: deployments.resourceId,
                    status: deployments.status,
                    createdAt: deployments.createdAt,
                })
                .from(deployments)
                .where(
                    and(
                        // A sandbox's state comes from its own row, so only a finished attempt dates it.
                        or(
                            eq(deployments.name, "DeployResource"),
                            and(
                                eq(deployments.name, "ProvisionSandbox"),
                                eq(deployments.status, "ready"),
                            ),
                        ),
                        inArray(
                            deployments.resourceId,
                            db
                                .select({ id: resources.id })
                                .from(resources)
                                .where(inArray(resources.projectId, projectIds)),
                        ),
                    ),
                )
                .orderBy(deployments.resourceId, desc(deployments.createdAt))
                .as("latest");

            const resourceRows = await db
                .select({
                    id: resources.id,
                    name: resources.name,
                    projectId: resources.projectId,
                    environmentId: resources.environmentId,
                    // Uploaded icons are data URLs of up to a megabyte each. Browsers load them
                    // from a cacheable URL instead; API keys keep the inline value.
                    icon: apiKey
                        ? resources.icon
                        : sql<
                              string | null
                          >`case when ${resources.icon} like 'data:%' then null else ${resources.icon} end`,
                    iconVersion: sql<
                        string | null
                    >`case when ${resources.icon} like 'data:%' then left(md5(${resources.icon}), 12) end`,
                    type: resources.type,
                    imported: resources.imported,
                    spec: resources.spec,
                    draftSpec: resources.draftSpec,
                    // Only read to match the canvas's exporter folding; never sent to the client.
                    settings: resources.settings,
                    updatedAt: resources.updatedAt,
                    status: latest.status,
                    deployedAt: latest.createdAt,
                    bucketStatus: s3Buckets.status,
                    sandboxStatus: sandboxes.status,
                })
                .from(resources)
                .leftJoin(latest, eq(latest.resourceId, resources.id))
                // Buckets and sandboxes have their own jobs, so their state lives here.
                .leftJoin(s3Buckets, eq(s3Buckets.resourceId, resources.id))
                .leftJoin(sandboxes, eq(sandboxes.resourceId, resources.id))
                .where(inArray(resources.projectId, projectIds))
                .orderBy(asc(resources.createdAt));

            const visibleResources = resourceRows.filter((row) =>
                canAccessEnvironment(access, row.projectId, row.environmentId),
            );

            const resourcesByProject = Map.groupBy(visibleResources, (row) => row.projectId);

            // API keys have no user, so nothing is starred for them.
            const favorites = new Set(
                session?.user
                    ? (
                          await db
                              .select({ projectId: projectFavorites.projectId })
                              .from(projectFavorites)
                              .where(eq(projectFavorites.userId, session.user.id))
                      ).map((row) => row.projectId)
                    : [],
            );

            const templateFor = templateMatcher(templates);

            return rows.map((project) => {
                const items = resourcesByProject.get(project.id) ?? [];

                const activity = items.reduce(
                    (value, item) =>
                        Math.max(value, item.updatedAt.getTime(), item.deployedAt?.getTime() ?? 0),
                    project.updatedAt.getTime(),
                );

                return {
                    ...project,
                    favorite: favorites.has(project.id),
                    lastActivityAt: new Date(activity),
                    resources: items.flatMap((item) => {
                        // Specs stay server-side; the card only needs what its tile shows.
                        const saved = item.draftSpec ?? item.spec;

                        // An anchor may use a hidden value as an image too.
                        const image = serviceImages(saved, canReadSecrets(access, item))[0] ?? null;

                        // The canvas shows it as a tray on its database's card, so it gets no tile.
                        if (foldsIntoDatabase(item, items)) return [];

                        // SAFETY: `latest.status` is `deployments.status`, a DeploymentStatus
                        // column; the subquery alias only widens its type to string.
                        const deploymentStatus = (item.status ?? null) as DeploymentStatus | null;

                        return {
                            id: item.id,
                            name: item.name,
                            icon:
                                item.icon ??
                                (item.iconVersion
                                    ? resourceIconUrl(item.id, item.iconVersion)
                                    : null),
                            type: item.type,
                            imported: item.imported,
                            image,
                            // Logos are large, so the client looks this app id up in the template list.
                            template: templateFor(image),
                            status: item.bucketStatus
                                ? bucketDeploymentStatus[item.bucketStatus]
                                : item.sandboxStatus
                                  ? sandboxDeploymentStatus[item.sandboxStatus]
                                  : deploymentStatus,
                            deployedAt: item.deployedAt,
                        };
                    }),
                };
            });
        }),

    createProject: organizationProcedure
        .meta(scope("projects", "write", { orgWideOnly: true }))
        .meta(audit("project.create", "project"))
        .input(
            v.object({
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                description: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
                clusterId: v.pipe(v.string(), v.uuid()),
                // Production's; every other environment picks its own.
                namespace: namespaceInput,
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [cluster] = await db
                .select({
                    id: clusters.id,
                    kind: clusters.kind,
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

            if (!cluster) {
                throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });
            }

            if (cluster.provisioning)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "This cluster is still being set up.",
                });

            const description = input.description?.trim() ? input.description.trim() : null;

            const project = await db.transaction(async (tx) => {
                await assertNamespaceFree(tx, cluster.id, input.namespace);

                // The database adds its production environment.
                const [created] = await tx
                    .insert(projects)
                    .values({
                        id: randomUUID(),
                        name: input.name.trim(),
                        description,
                        clusterId: cluster.id,
                    })
                    .returning({
                        id: projects.id,
                        name: projects.name,
                        description: projects.description,
                        clusterId: projects.clusterId,
                        createdAt: projects.createdAt,
                        updatedAt: projects.updatedAt,
                    });

                if (input.namespace)
                    await tx
                        .update(environments)
                        .set({ namespace: input.namespace })
                        .where(eq(environments.id, created!.id));

                return created!;
            });

            return { ...project, clusterKind: cluster.kind, resourceCount: 0 };
        }),

    updateProject: organizationProcedure
        .meta(scope("projects", "write"))
        .meta(audit("project.update", "project", ["name"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                description: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            assertWholeProjectAccess(access, input.projectId);

            const [project] = await db
                .update(projects)
                .set({ name: input.name, description: input.description || null })
                .where(
                    and(
                        eq(projects.id, input.projectId),
                        sql`${projects.isInternal} is not true`,
                        inArray(
                            projects.clusterId,
                            db
                                .select({ id: clusters.id })
                                .from(clusters)
                                .where(eq(clusters.organizationId, organizationId)),
                        ),
                    ),
                )
                .returning({
                    id: projects.id,
                    name: projects.name,
                    description: projects.description,
                });

            if (!project) {
                throw new ORPCError("NOT_FOUND", { message: "Project not found." });
            }

            return project;
        }),
    setCanvasLayout: organizationProcedure
        .meta(scope("projects", "write"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                layout: v.pipe(
                    v.record(
                        // A card's key ends in the name its Compose file gives it, which can be long.
                        v.pipe(v.string(), v.maxLength(512)),
                        v.object({
                            x: v.pipe(v.number(), v.finite()),
                            y: v.pipe(v.number(), v.finite()),
                        }),
                    ),
                    v.check(
                        (entries) => Object.keys(entries).length <= 5_000,
                        "Canvas layout payload is too large.",
                    ),
                ),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            assertWholeProjectAccess(access, input.projectId);

            const [owned] = await db
                .select({ id: projects.id })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .where(
                    and(
                        eq(projects.id, input.projectId),
                        sql`${projects.isInternal} is not true`,
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!owned) {
                throw new ORPCError("NOT_FOUND", { message: "Project not found." });
            }

            // Prune stale positions left behind by deleted cards before enforcing the cap.
            const [projectResources, projectGroups] = await Promise.all([
                db
                    .select({ id: resources.id })
                    .from(resources)
                    .where(eq(resources.projectId, input.projectId)),
                db
                    .select({ id: resourceGroups.id })
                    .from(resourceGroups)
                    .where(eq(resourceGroups.projectId, input.projectId)),
            ]);

            const liveIds = new Set([
                ...projectResources.map((row) => row.id),
                ...projectGroups.map((row) => row.id),
            ]);

            const prunedLayout = Object.fromEntries(
                Object.entries(input.layout).filter(([key]) => {
                    const [first, second] = key.split(/[:/#]/u);
                    const targetId = first === "group" ? second : first;

                    return targetId !== undefined && liveIds.has(targetId);
                }),
            );

            if (Object.keys(prunedLayout).length > 500)
                throw new ORPCError("BAD_REQUEST", {
                    message: "Canvas layout cannot have more than 500 entries.",
                });

            const [project] = await db
                .update(projects)
                .set({
                    canvasLayout: prunedLayout,
                    // Dragging a card is not project activity.
                    updatedAt: sql`${projects.updatedAt}`,
                })
                .where(eq(projects.id, input.projectId))
                .returning({ id: projects.id });

            if (!project) {
                throw new ORPCError("NOT_FOUND", { message: "Project not found." });
            }

            return project;
        }),

    // Removes every resource's services from the cluster, then the project. Buckets go first,
    // through their own flow, so their provider keys are revoked. Volume cards refuse it, unless
    // `deleteVolumes` deletes them and their data too, once the services that used them are gone.
    deleteProject: organizationProcedure
        .meta(scope("projects", "write"))
        .meta(audit("project.delete", "project", ["deleteVolumes"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                deleteVolumes: v.optional(v.boolean()),
            }),
        )
        .handler(async ({ context: { access, apiKey, db, organizationId }, input }) => {
            assertWholeProjectAccess(access, input.projectId);

            // What deleting one volume takes. API keys don't need it, since ones made before this rule
            // delete projects without it.
            if (input.deleteVolumes && !apiKey)
                assertScope(access.grants, { domain: "volumes", action: "write" });

            return db.transaction(async (tx) => {
                const [project] = await tx
                    .select({ id: projects.id, clusterId: projects.clusterId })
                    .from(projects)
                    .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                    .where(
                        and(
                            eq(projects.id, input.projectId),
                            sql`${projects.isInternal} is not true`,
                            eq(clusters.organizationId, organizationId),
                        ),
                    )
                    .for("update", { of: projects });

                if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

                await removeAllResources(
                    tx,
                    project.clusterId,
                    eq(resources.projectId, project.id),
                    input.deleteVolumes ?? false,
                );

                await tx.delete(projects).where(eq(projects.id, project.id));

                return { id: project.id };
            });
        }),
};
