import { appSecret } from "@clowder/config/env";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { clusterBuilders } from "@clowder/db/builders";
import { liveDeploymentFirst, newestDeploymentFirst } from "@clowder/db/deployments";
import {
    clusterMonitoring,
    clusters,
    deployments,
    environments,
    projects,
    resources,
    resourceDeploymentInputs,
    s3Buckets,
    sandboxes,
    type DeploymentMetadata,
    type DeploymentStatus,
} from "@clowder/db/schema/index";
import { unwrap, type UcClient } from "@clowder/uncloud";
import {
    GREPTIME_SERVICE,
    ALLOY_SERVICE,
    GREPTIME_USERNAME,
    MONITORING_DATABASE,
} from "@clowder/uncloud/monitoring-compose";
import { decryptMonitoringPassword } from "@clowder/uncloud/secrets";
import { scrapeIntervalOf } from "@clowder/uncloud/scrape-interval";
import { storedMetricsOf, storedMetricsPattern } from "@clowder/uncloud/stored-metrics";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../../audit";
import {
    clusterMiddleware,
    organizationProcedure,
    resourceMiddleware,
    resourceReadMiddleware,
    uncloudClient,
    uncloudMiddleware,
} from "../..";
import {
    allowedEnvironmentColumns,
    assertEnvironmentAccess,
    assertWrittenReferencesAllowed,
    hasScope,
    scope,
    type Access,
} from "../../scopes";
import {
    assertSpecVisible,
    canReadSecrets,
    HIDDEN_VALUE,
    hideContainerValues,
    hideSpecValues,
    shownContainer,
    patchHiddenEnv,
    readsEveryValue,
    restoreComments,
    shownEnv,
} from "../../secrets";
import { deployedImages, literalImages } from "../cluster/deployments";
import { referenceEnv } from "@clowder/workflows/references";
import { parseManifests, stopBlocker, type KubernetesObject } from "@clowder/kubernetes/manifests";
import { runtimeContainers, setWorkloadsRunning } from "@clowder/kubernetes/runtime";
import { importedContainers } from "@clowder/kubernetes/workloads";
import { moveComposeEnvironment } from "@clowder/uncloud/compose-ports";
import {
    formatComposeFile,
    resourceComposePrefix,
    resourceEnv,
    resourceEnvOrEmpty,
} from "@clowder/uncloud/compose";
import { composeResourceTypes } from "../../databases";
import { resourceIcon, resourceIconColumns } from "../../resources/icon";
import { serviceReader } from "../../service-values";
import { imageKey } from "@clowder/config/image-reference";
import { registryImageSize } from "../../registry";
import { namespaceOf } from "../../environment-kind";
import { environmentIdInput } from "../../environments";
import { assertPrefixFree } from "../environments";
import { lockedComposeResource, resourceEditInput, resourceGitRouter } from "./git";
import { resourceDiscardRouter } from "./discard";
import { resourceImagesRouter } from "./images";
import { resourceMetricsRouter } from "./metrics";
import { resourcePostgresRouter } from "./postgres";
import { assertProjectVisible, editableResource, organizationProject } from "./access";
import { resourceGroupsRouter } from "./groups";
import { resourceTransferRouter } from "./transfer";
import { gitText } from "../connections";
import { machineName } from "../cluster/initialization";
import { isMonitoringResource, resourceLogsRouter } from "./logs";

import { resourceDeployRouter } from "./deploy";
import { resourceRollbackRouter } from "./rollback";
import { resourceMoveRouter } from "./move";
import { resourceMountsRouter } from "./mounts";
import { resourceGraphRouter } from "./graph";
import { resourceCreateRouter } from "./create";
import { resourceImportRouter } from "./import";
import { resourceConnectionRouter } from "./connection";
import { settingsWithEnv } from "../../resources/variables";

const MAX_ENV_LENGTH = 256 * 1024;

// The Uncloud services a resource runs: the last ready deploy's, or the draft's before one.
async function resourceServiceNames(db: Database, resource: Resource) {
    const monitoring = await isMonitoringResource(db, resource.id);

    const snapshot = monitoring
        ? undefined
        : (await deployedSnapshots(db, [resource.id])).get(resource.id);

    return serviceNamesFor(resource, snapshot, monitoring);
}

const variablesChanged = () =>
    new ORPCError("CONFLICT", {
        message:
            "These Variables changed while you were editing. Copy your edits, reopen the editor and try again.",
    });

type Resource = typeof resources.$inferSelect;

type DeployedSnapshot = { spec: string | null; prefix: string | null };

// The sidecar passes Docker's image summaries through untyped; these are the fields sizes need.
const dockerImageSchema = v.object({
    RepoTags: v.nullish(v.array(v.string())),
    RepoDigests: v.nullish(v.array(v.string())),
    Size: v.number(),
});

const createdSchema = v.object({ Created: v.string() });

/** When Docker created a container, by its inspection. */
function createdAt<Container>(container: Container) {
    const parsed = v.safeParse(createdSchema, container);

    return parsed.success ? parsed.output.Created : null;
}

const servicesInFlight = new Map<string, ReturnType<typeof readServices>>();

const readServices = (uc: UcClient) =>
    unwrap(uc.GET("/api/v1/services", { signal: AbortSignal.timeout(15_000) }));

/** Every service of a cluster with its containers, asked for once by the canvases that poll together. */
function clusterServices(clusterId: string, uc: UcClient) {
    const reading =
        servicesInFlight.get(clusterId) ??
        readServices(uc).finally(() => servicesInFlight.delete(clusterId));

    servicesInFlight.set(clusterId, reading);

    return reading;
}

/** The latest successful deploy of each resource, which says what actually runs. */
async function deployedSnapshots(db: Database, resourceIds: string[]) {
    // One index lookup per resource: `distinct on` would read every deployment it ever had.
    const latest = db
        .select({
            spec: deployments.spec,
            prefix: resourceDeploymentInputs.prefix,
        })
        .from(deployments)
        .leftJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .where(
            and(
                eq(deployments.resourceId, resources.id),
                eq(deployments.name, "DeployResource"),
                eq(deployments.status, "ready"),
            ),
        )
        .orderBy(...liveDeploymentFirst)
        .limit(1)
        .as("latest");

    const rows = await db
        .select({ resourceId: resources.id, spec: latest.spec, prefix: latest.prefix })
        .from(resources)
        .innerJoinLateral(latest, sql`true`)
        .where(inArray(resources.id, resourceIds));

    return new Map<string, DeployedSnapshot>(
        rows.map(({ resourceId, ...row }) => [resourceId, row]),
    );
}

/** The manifests a Kubernetes resource's last ready deploy applied. Throws when they don't parse. */
function deployedObjects(resource: Resource, snapshot: DeployedSnapshot | undefined) {
    return parseManifests(snapshot?.spec ?? resource.spec ?? "");
}

/** The objects an imported resource's snapshot shows; none when it no longer parses. */
function importedObjects(resource: Resource) {
    try {
        return parseManifests(resource.spec ?? "");
    } catch {
        return [];
    }
}

function unreachableCluster(error: Error): never {
    throw new ORPCError("BAD_GATEWAY", {
        message: `Could not reach the Kubernetes cluster: ${error.message}`,
    });
}

/** The Uncloud service names a resource runs as. Throws for a deployed spec that no longer parses. */
function serviceNamesFor(
    resource: Resource,
    snapshot: DeployedSnapshot | undefined,
    monitoring: boolean,
) {
    if (monitoring) return [GREPTIME_SERVICE, ALLOY_SERVICE];

    if (!resource.spec && !resource.draftSpec) {
        throw new ORPCError("NOT_FOUND", { message: "Resource has no compose spec." });
    }

    const deployed = snapshot?.spec ?? (resource.spec?.trim() ? resource.spec : null);

    try {
        return formatComposeFile(
            deployed ?? resource.draftSpec!,
            snapshot?.prefix ?? resourceComposePrefix(resource),
        ).serviceNames;
    } catch (error) {
        // Before the first deploy the draft is only a guess at what runs, and an
        // unfinished one is not an error worth showing next to the editor.
        if (!deployed) return [];

        throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Invalid compose spec.",
        });
    }
}

/**
 * The images a project's resources name, by `imageKey`, for a caller who may not read every value in
 * the organization: the cluster's list has the tags other resources' Variables were filled into.
 */
async function readableImages(db: Database, access: Access, projectId: string) {
    if (readsEveryValue(access)) return null;

    const rows = await db
        .select()
        .from(resources)
        .where(
            and(
                eq(resources.projectId, projectId),
                allowedEnvironmentColumns(access, resources.projectId, resources.environmentId),
                inArray(resources.type, composeResourceTypes),
            ),
        );

    const readable = rows.flatMap((row) => (canReadSecrets(access, row) ? [row.id] : []));

    // What ran, by the names builds and earlier Variables gave it.
    const deployed = readable.length
        ? await db
              .selectDistinct({
                  images: sql<Record<string, string>>`${deployments.metadata} -> 'images'`,
              })
              .from(deployments)
              .where(
                  and(
                      inArray(deployments.resourceId, readable),
                      sql`jsonb_typeof(${deployments.metadata} -> 'images') = 'object'`,
                  ),
              )
        : [];

    const images = rows.flatMap((row) =>
        canReadSecrets(access, row)
            ? [row.spec, row.draftSpec].flatMap((spec) =>
                  Object.values(deployedImages(spec, resourceEnvOrEmpty(row))),
              )
            : // An anchor may use a hidden value as an image too.
              [
                  ...literalImages({
                      spec: row.spec && hideSpecValues(row.spec),
                      draftSpec: row.draftSpec && hideSpecValues(row.draftSpec),
                  }),
              ],
    );

    return new Set(
        [...images, ...deployed.flatMap((row) => Object.values(row.images))].map((image) =>
            imageKey(image),
        ),
    );
}

export const resourcesRouter = {
    ...resourceGitRouter,
    ...resourceTransferRouter,
    ...resourceImportRouter,
    ...resourceGroupsRouter,
    ...resourceDiscardRouter,
    ...resourceMetricsRouter,
    ...resourceLogsRouter,
    ...resourcePostgresRouter,
    ...resourceDeployRouter,
    ...resourceImagesRouter,
    ...resourceRollbackRouter,
    ...resourceMoveRouter,
    ...resourceMountsRouter,
    ...resourceGraphRouter,
    ...resourceCreateRouter,
    ...resourceConnectionRouter,
    updateComposeSpec: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_spec", "resource"))
        .input(
            v.object({
                ...resourceEditInput,
                spec: gitText,
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db }, input }) =>
            db.transaction(async (tx) => {
                const locked = await lockedComposeResource(tx, access, input);
                assertSpecVisible(access, locked);
                const spec = restoreComments(access, locked, input.spec, locked.draftSpec);

                // A Git source would put them back on the next sync, so its file stays as written.
                // Manifests keep their env too; drafts are only checked on deploy.
                const { compose, env } =
                    locked.gitSource || locked.type === "manifests"
                        ? { compose: spec, env: resourceEnv(locked) }
                        : moveComposeEnvironment(spec, resourceEnv(locked));

                await assertWrittenReferencesAllowed(
                    tx,
                    access,
                    locked.projectId,
                    referenceEnv({ type: locked.type, settings: { env } }, compose),
                    referenceEnv(locked, locked.draftSpec ?? locked.spec),
                    locked.id,
                );

                const [resource] = await tx
                    .update(resources)
                    .set({
                        draftSpec: compose,
                        settings: settingsWithEnv(locked, env),
                    })
                    .where(eq(resources.id, input.resourceId))
                    .returning();

                return resource!;
            }),
        ),

    updateVariables: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_variables", "resource"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                env: v.pipe(v.string(), v.maxLength(MAX_ENV_LENGTH)),
                // The Variables the edit started from; a save over someone else's change is refused.
                expectedEnv: v.optional(v.string()),
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db, organizationId, resource: current }, input }) => {
            // Unreadable ones count as empty here: saving replaces them, which the panel warns about.
            const stored = resourceEnvOrEmpty(current);
            let { env, expectedEnv } = input;

            // Someone the values are hidden from sends back the ones they left alone as shown.
            if (!canReadSecrets(access, current)) {
                env = patchHiddenEnv(stored, env);

                // Whether another text is the real one isn't theirs to know.
                if (![undefined, shownEnv(stored, current)].includes(expectedEnv))
                    throw variablesChanged();

                expectedEnv = stored;
            }

            await assertWrittenReferencesAllowed(
                db,
                access,
                input.projectId,
                env,
                stored,
                current.id,
            );

            const scope = and(
                eq(resources.id, input.resourceId),
                eq(resources.projectId, input.projectId),
                inArray(resources.type, composeResourceTypes),
                sql`${resources.projectId} in (${organizationProject(db, organizationId, input.projectId)})`,
                editableResource,
            );

            // Encrypted Variables can't be compared in SQL, so the row is locked and compared here.
            return db.transaction(async (tx) => {
                const [locked] = await tx
                    .select({ id: resources.id, settings: resources.settings })
                    .from(resources)
                    .where(scope)
                    .for("update");

                if (!locked)
                    throw new ORPCError("NOT_FOUND", { message: "Compose resource not found." });

                if (expectedEnv !== undefined && resourceEnvOrEmpty(locked) !== expectedEnv)
                    throw variablesChanged();

                const [resource] = await tx
                    .update(resources)
                    .set({ settings: settingsWithEnv(locked, env) })
                    .where(eq(resources.id, locked.id))
                    .returning();

                return resource!;
            });
        }),

    updateSettings: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_settings", "resource", ["prefixNames"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                prefixNames: v.boolean(),
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { db, organizationId }, input }) => {
            if (input.prefixNames) {
                const [caddy] = await db
                    .select({ id: clusters.id })
                    .from(clusters)
                    .where(eq(clusters.caddyResourceId, input.resourceId))
                    .limit(1);

                // Uncloud only treats a service called `caddy` as ingress.
                if (caddy)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "The cluster's Caddy keeps its names unprefixed.",
                    });
            }

            return db.transaction(async (tx) => {
                const [resource] = await tx
                    .update(resources)
                    .set({
                        settings: sql`coalesce(${resources.settings}, '{}'::jsonb) || jsonb_build_object('prefixNames', ${input.prefixNames}::boolean)`,
                    })
                    .where(
                        and(
                            eq(resources.id, input.resourceId),
                            eq(resources.projectId, input.projectId),
                            inArray(resources.type, composeResourceTypes),
                            sql`${resources.projectId} in (${organizationProject(tx, organizationId, input.projectId)})`,
                            editableResource,
                        ),
                    )
                    .returning();

                if (!resource) {
                    throw new ORPCError("NOT_FOUND", { message: "Compose resource not found." });
                }

                const [project] = await tx
                    .select({ clusterId: projects.clusterId })
                    .from(projects)
                    .where(eq(projects.id, resource.projectId));

                await assertPrefixFree(tx, project!.clusterId, resource);

                return resource;
            });
        }),

    /** Picks the builder for the resource's images; null goes back to the cluster's default. */
    setBuilder: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.set_builder", "resource", ["builderId"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                builderId: v.nullable(v.pipe(v.string(), v.uuid())),
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { db, organizationId }, input }) => {
            const project = await assertProjectVisible(db, organizationId, input.projectId);

            if (
                input.builderId &&
                !(await clusterBuilders(db, project.clusterId)).some(
                    ({ id }) => id === input.builderId,
                )
            )
                throw new ORPCError("NOT_FOUND", { message: "Builder not found." });

            const settings = sql`coalesce(${resources.settings}, '{}'::jsonb) - 'builderId'`;

            const [resource] = await db
                .update(resources)
                .set({
                    settings: input.builderId
                        ? sql`${settings} || jsonb_build_object('builderId', ${input.builderId}::text)`
                        : settings,
                })
                .where(
                    and(
                        eq(resources.id, input.resourceId),
                        eq(resources.projectId, input.projectId),
                        inArray(resources.type, composeResourceTypes),
                        editableResource,
                    ),
                )
                .returning();

            if (!resource)
                throw new ORPCError("NOT_FOUND", { message: "Compose resource not found." });

            return resource;
        }),

    updateDetails: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update", "resource", ["name"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                description: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
                icon: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(1_000_000))),
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { apiKey, db, organizationId }, input }) => {
            const description = input.description?.trim() ? input.description.trim() : null;
            const icon = input.icon?.trim() ? input.icon.trim() : null;
            // Lists send browsers an uploaded icon's URL, and a rename sends it back.
            const unchanged = !apiKey && icon?.startsWith(`/resource-icons/${input.resourceId}?v=`);

            const [resource] = await db
                .update(resources)
                .set({
                    name: input.name.trim(),
                    description,
                    ...(!unchanged && { icon }),
                })
                .where(
                    and(
                        eq(resources.id, input.resourceId),
                        eq(resources.projectId, input.projectId),
                        inArray(resources.type, composeResourceTypes),
                        sql`${resources.projectId} in (${organizationProject(db, organizationId, input.projectId)})`,
                        editableResource,
                    ),
                )
                .returning();

            if (!resource) {
                throw new ORPCError("NOT_FOUND", { message: "Compose resource not found." });
            }

            return resource;
        }),

    listResources: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                environmentId: environmentIdInput,
            }),
        )
        .handler(async ({ context: { access, apiKey, db, organizationId }, input }) => {
            await assertProjectVisible(db, organizationId, input.projectId);
            assertEnvironmentAccess(
                access,
                input.projectId,
                input.environmentId ?? input.projectId,
            );

            const latest = db
                .select({
                    id: deployments.id,
                    status: deployments.status,
                    progress: deployments.progress,
                    createdAt: deployments.createdAt,
                    finishedAt: deployments.finishedAt,
                    source: sql<
                        DeploymentMetadata["source"] | null
                    >`${deployments.metadata}->>'source'`.as("source"),
                })
                .from(deployments)
                .where(
                    and(
                        eq(deployments.name, "DeployResource"),
                        eq(deployments.resourceId, resources.id),
                    ),
                )
                .orderBy(newestDeploymentFirst)
                .limit(1)
                .as("latest");

            const rows = await db
                .select({
                    id: resources.id,
                    name: resources.name,
                    description: resources.description,
                    ...resourceIconColumns,
                    // API keys keep the inline value.
                    ...(apiKey && { icon: resources.icon }),
                    type: resources.type,
                    engine: sql<string | null>`${resources.settings}->>'engine'`,
                    projectId: resources.projectId,
                    environmentId: resources.environmentId,
                    namespace: environments.namespace,
                    groupId: resources.groupId,
                    // A workload Clowder didn't deploy: the canvas shows it read-only.
                    imported: resources.imported,
                    gitBranch: sql<string | null>`${resources.gitSource}->>'branch'`,
                    gitRevision: sql<string | null>`${resources.gitSource}->>'revision'`,
                    // Null with a branch is a public repository, which never takes commits.
                    gitConnectionId: resources.gitConnectionId,
                    // Connected, not an app source, and (for manifests) a single YAML file.
                    gitCommittable: sql<boolean>`${resources.gitConnectionId} is not null and coalesce(${resources.gitSource}->>'app', 'false') <> 'true' and (${resources.type} <> 'manifests' or coalesce(${resources.gitSource}->>'path', '') ~* '\\.ya?ml$')`,
                    createdAt: resources.createdAt,
                    updatedAt: resources.updatedAt,
                    deploymentId: latest.id,
                    deploymentStatus: sql<DeploymentStatus | null>`${latest.status}`,
                    deploymentProgress: latest.progress,
                    deploymentCreatedAt: latest.createdAt,
                    deploymentFinishedAt: latest.finishedAt,
                    deploymentSource: latest.source,
                    bucketStatus: s3Buckets.status,
                    sandboxStatus: sandboxes.status,
                })
                .from(resources)
                .innerJoin(environments, eq(environments.id, resources.environmentId))
                .leftJoinLateral(latest, sql`true`)
                .leftJoin(s3Buckets, eq(s3Buckets.resourceId, resources.id))
                .leftJoin(sandboxes, eq(sandboxes.resourceId, resources.id))
                .where(
                    and(
                        eq(resources.projectId, input.projectId),
                        eq(resources.environmentId, input.environmentId ?? input.projectId),
                    ),
                )
                .orderBy(asc(resources.createdAt));

            return rows.map(({ iconVersion, ...row }) => ({
                ...row,
                icon: resourceIcon({ ...row, iconVersion }),
            }));
        }),

    getResource: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .use(resourceReadMiddleware)
        .handler(async ({ context: { access, db, resource } }) => {
            const [monitoring] = await db
                .select({
                    clusterId: clusterMonitoring.clusterId,
                    encryptedPassword: clusterMonitoring.encryptedPassword,
                    configuration: clusters.initializationConfiguration,
                    initializedAt: clusters.initializedAt,
                    sidecarUrl: clusters.sidecarUrl,
                    sidecarToken: clusters.sidecarToken,
                    sidecarCertificate: clusters.sidecarCertificate,
                })
                .from(clusterMonitoring)
                .innerJoin(clusters, eq(clusters.id, clusterMonitoring.clusterId))
                .where(eq(clusterMonitoring.resourceId, resource.id))
                .limit(1);

            if (!monitoring) return resource;

            // Monitoring values are injected at deploy time and never stored as resource env.
            let password = "";

            try {
                password = decryptMonitoringPassword(
                    monitoring.encryptedPassword,
                    appSecret(),
                    monitoring.clusterId,
                );
            } catch {
                password = "";
            }

            const saved = monitoring.configuration?.machine ?? "";

            // Pre-rename configurations stored an ID; show its current name when reachable.
            const machine = await unwrap(
                uncloudClient(monitoring).GET("/api/v1/machines", {
                    signal: AbortSignal.timeout(5_000),
                }),
            ).then(
                ({ items }) => machineName(items, saved),
                () => saved,
            );

            const env = [
                ["GREPTIME_URL", `http://${GREPTIME_SERVICE}.internal:4006`],
                ["GREPTIME_DB", MONITORING_DATABASE],
                ["GREPTIME_USERNAME", GREPTIME_USERNAME],
                [
                    "GREPTIME_PASSWORD",
                    // What the cluster page asks for to show it.
                    hasScope(access.grants, { domain: "clusters", action: "write" })
                        ? password
                        : HIDDEN_VALUE,
                ],
                ["GREPTIME_MACHINE", machine],
                ["CLUSTER_ID", monitoring.clusterId],
                ["SCRAPE_INTERVAL", `${scrapeIntervalOf(monitoring.configuration)}s`],
                ["STORED_METRICS", storedMetricsPattern[storedMetricsOf(monitoring.configuration)]],
            ]
                .map(([key, value]) => `${key}=${value}`)
                .join("\n");

            // The initialized stack is the deployed template; expose it so views treat it as deployed.
            return {
                ...resource,
                spec: monitoring.initializedAt ? resource.draftSpec : resource.spec,
                settings: { ...monitoring.configuration, machine, env: `${env}\n` },
            };
        }),
    getContainers: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .use(clusterMiddleware)
        .use(resourceReadMiddleware)
        .handler(async ({ context: { access, db, resource, target }, input }) => {
            if ("kubernetes" in target && resource.imported) {
                const containers = await importedContainers(
                    target.kubernetes,
                    [{ id: resource.id, objects: importedObjects(resource) }],
                    AbortSignal.timeout(15_000),
                ).catch(unreachableCluster);

                return (containers.get(resource.id) ?? []).map((item) =>
                    hideContainerValues(canReadSecrets(access, resource), item),
                );
            }

            if ("kubernetes" in target) {
                const snapshot = (await deployedSnapshots(db, [resource.id])).get(resource.id);
                let objects: KubernetesObject[] = [];

                try {
                    objects = deployedObjects(resource, snapshot);
                } catch {
                    // Manifests that no longer parse name no workloads to show.
                }

                const containers = await runtimeContainers(
                    target.kubernetes,
                    await namespaceOf(db, resource.environmentId),
                    [{ id: resource.id, objects }],
                    AbortSignal.timeout(15_000),
                ).catch(unreachableCluster);

                return (containers.get(resource.id) ?? []).map((item) =>
                    hideContainerValues(canReadSecrets(access, resource), item),
                );
            }

            const { uc } = target;
            const names = await resourceServiceNames(db, resource);
            const reads = await serviceReader(db, access, input.clusterId, names);

            const containers = await Promise.all(
                names.map(async (id) => {
                    const result = await uc.GET("/api/v1/services/{id}", {
                        params: { path: { id } },
                    });

                    if (result.response.status === 404) return [];

                    const service = await unwrap(result);

                    return service.containers.map((item) =>
                        hideContainerValues(reads(id, createdAt(item.container)), item),
                    );
                }),
            );

            return containers.flat();
        }),

    // What `uc images` reports for the cluster, keyed by `imageKey`; images not pulled yet are missing.
    getImageSizes: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                projectId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .use(uncloudMiddleware)
        .handler(async ({ context: { access, db, organizationId, uc }, input }) => {
            const project = await assertProjectVisible(db, organizationId, input.projectId);

            if (project.clusterId !== input.clusterId)
                throw new ORPCError("NOT_FOUND", { message: "Project not found." });

            const { items } = await unwrap(
                uc.GET("/api/v1/images", { signal: AbortSignal.timeout(10_000) }),
            );

            const named = await readableImages(db, access, input.projectId);

            const sizes: Record<string, number> = {};

            for (const image of items.flatMap((machine) => machine.images)) {
                const parsed = v.safeParse(dockerImageSchema, image);

                if (!parsed.success) continue;
                const { RepoTags, RepoDigests, Size } = parsed.output;

                for (const reference of [...(RepoTags ?? []), ...(RepoDigests ?? [])]) {
                    const key = imageKey(reference);

                    // Machines report one image differently (a partial unpack is smaller), so keep the largest.
                    if (key && (!named || named.has(key)))
                        sizes[key] = Math.max(sizes[key] ?? 0, Size);
                }
            }

            return sizes;
        }),

    // For images the cluster hasn't pulled yet: the download size their registry reports, or `null`
    // for a private or missing image, which is an expected answer rather than a failure.
    getRegistryImageSize: organizationProcedure
        .meta(scope("resources", "read"))
        .input(v.object({ image: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512)) }))
        .handler(({ input }) => registryImageSize(input.image).catch(() => null)),

    // Containers of every resource in a project from one sidecar call, so the canvas polls once
    // instead of once per card. Keyed by resource id; a resource that does not parse has none.
    // Each container carries its Compose service name, so a collapsed stack can count its services.
    getProjectContainers: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                projectId: v.pipe(v.string(), v.uuid()),
                // Production, which has the project's id, when left out.
                environmentId: environmentIdInput,
            }),
        )
        .use(clusterMiddleware)
        .handler(async ({ context: { access, apiKey, db, organizationId, target }, input }) => {
            const project = await assertProjectVisible(db, organizationId, input.projectId);
            assertEnvironmentAccess(
                access,
                input.projectId,
                input.environmentId ?? input.projectId,
            );

            if (project.clusterId !== input.clusterId)
                throw new ORPCError("NOT_FOUND", { message: "Project not found." });

            if ("kubernetes" in target) {
                const list = await db
                    .select()
                    .from(resources)
                    .where(
                        and(
                            eq(resources.projectId, input.projectId),
                            eq(resources.environmentId, input.environmentId ?? input.projectId),
                            eq(resources.type, "manifests"),
                        ),
                    );

                if (list.length === 0) return {};

                // Imported workloads run in their own namespaces, under their own labels.
                const owned = list.filter((resource) => !resource.imported);
                const imported = list.filter((resource) => resource.imported);

                const snapshots = await deployedSnapshots(
                    db,
                    owned.map((resource) => resource.id),
                );

                const namespace = await namespaceOf(db, input.environmentId ?? input.projectId);

                const [containers, shown] = await Promise.all([
                    runtimeContainers(
                        target.kubernetes,
                        namespace,
                        owned.map((resource) => {
                            try {
                                return {
                                    id: resource.id,
                                    objects: deployedObjects(resource, snapshots.get(resource.id)),
                                };
                            } catch {
                                return { id: resource.id, objects: [] };
                            }
                        }),
                        AbortSignal.timeout(15_000),
                    ),
                    importedContainers(
                        target.kubernetes,
                        imported.map((resource) => ({
                            id: resource.id,
                            objects: importedObjects(resource),
                        })),
                        AbortSignal.timeout(15_000),
                    ),
                ]).catch(unreachableCluster);

                const readable = canReadSecrets(access, {
                    projectId: input.projectId,
                    environmentId: input.environmentId ?? input.projectId,
                });

                return Object.fromEntries(
                    [...containers, ...shown].map(([id, items]) => [
                        id,
                        items.map((item) => shownContainer(readable, !apiKey, item)),
                    ]),
                );
            }

            const { uc } = target;

            const list = await db
                .select()
                .from(resources)
                .where(
                    and(
                        eq(resources.projectId, input.projectId),
                        eq(resources.environmentId, input.environmentId ?? input.projectId),
                        inArray(resources.type, composeResourceTypes),
                    ),
                );

            if (list.length === 0) return {};

            const ids = list.map((resource) => resource.id);

            const [snapshots, monitoringRows, services] = await Promise.all([
                deployedSnapshots(db, ids),
                db
                    .select({ id: clusterMonitoring.resourceId })
                    .from(clusterMonitoring)
                    .where(inArray(clusterMonitoring.resourceId, ids)),
                clusterServices(input.clusterId, uc),
            ]);

            const monitoring = new Set(monitoringRows.map((row) => row.id));
            const byName = new Map(services.items.map((service) => [service.name, service]));

            const named = list.map((resource) => {
                const snapshot = snapshots.get(resource.id);

                try {
                    const names = serviceNamesFor(resource, snapshot, monitoring.has(resource.id));

                    return { resource, snapshot, names };
                } catch {
                    return { resource, snapshot, names: [] };
                }
            });

            const reads = await serviceReader(
                db,
                access,
                input.clusterId,
                named.flatMap(({ names }) => names),
            );

            return Object.fromEntries(
                named.map(({ resource, snapshot, names }) => {
                    // Uncloud knows services by their prefixed names; the canvas by Compose's.
                    const prefix = snapshot?.prefix ?? resourceComposePrefix(resource);

                    return [
                        resource.id,
                        names.flatMap((name) => {
                            return (byName.get(name)?.containers ?? []).map((item) => ({
                                ...shownContainer(
                                    reads(name, createdAt(item.container)),
                                    !apiKey,
                                    item,
                                ),
                                service:
                                    prefix && name.startsWith(`${prefix}-`)
                                        ? name.slice(prefix.length + 1)
                                        : name,
                            }));
                        }),
                    ];
                }),
            );
        }),

    // Stops or starts the resource's containers in place. Nothing records it, so the next deploy
    // starts them again. On Kubernetes, Stop scales its workloads to zero (CronJobs are
    // suspended) and Start restores the deployed replicas; deploys own `replicas`, so they undo it.
    setRunning: organizationProcedure
        .meta(scope("resources", "deploy"))
        .meta(audit("resource.set_running", "resource", ["running"]))
        .input(
            v.object({
                clusterId: v.pipe(v.string(), v.uuid()),
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                running: v.boolean(),
            }),
        )
        .use(clusterMiddleware)
        .use(resourceMiddleware)
        .handler(async ({ context: { db, resource, target }, input }) => {
            if ("kubernetes" in target) {
                const snapshot = (await deployedSnapshots(db, [resource.id])).get(resource.id);
                let objects: KubernetesObject[];

                try {
                    objects = deployedObjects(resource, snapshot);
                } catch (error) {
                    throw new ORPCError("BAD_REQUEST", {
                        message: error instanceof Error ? error.message : "Invalid manifests.",
                    });
                }

                const blocked = input.running ? undefined : stopBlocker(objects);

                if (blocked) throw new ORPCError("PRECONDITION_FAILED", { message: blocked });

                await setWorkloadsRunning(
                    target.kubernetes,
                    await namespaceOf(db, resource.environmentId),
                    objects,
                    input.running,
                    AbortSignal.timeout(15_000),
                ).catch(unreachableCluster);

                return;
            }

            const { uc } = target;
            const names = await resourceServiceNames(db, resource);

            if (names.length === 0) {
                throw new ORPCError("BAD_REQUEST", { message: "Resource has no services to run." });
            }

            const path = input.running
                ? "/api/v1/services/{id}/start"
                : "/api/v1/services/{id}/stop";

            await Promise.all(
                names.map((id) => unwrap(uc.POST(path, { params: { path: { id } } }))),
            );
        }),
    getFormattedCompose: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .use(resourceReadMiddleware)
        .handler(({ context: { access, resource } }) => {
            if (!resource.draftSpec) {
                throw new ORPCError("NOT_FOUND", { message: "Resource has no compose draft." });
            }

            const prefix = resourceComposePrefix(resource);

            try {
                const formatted = formatComposeFile(
                    canReadSecrets(access, resource)
                        ? resource.draftSpec
                        : hideSpecValues(resource.draftSpec),
                    prefix,
                );

                return { ...formatted, prefix };
            } catch (error) {
                throw new ORPCError("BAD_REQUEST", {
                    message: error instanceof Error ? error.message : "Invalid compose spec.",
                });
            }
        }),
};
