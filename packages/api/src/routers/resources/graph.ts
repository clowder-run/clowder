import { ORPCError } from "@orpc/server";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import {
    clusterMonitoring,
    clusters,
    deployments,
    environments,
    projects,
    resources,
    resourceDeploymentInputs,
    sandboxes,
    volumes,
} from "@clowder/db/schema/index";
import { composeSystemVariables } from "@clowder/uncloud/compose";
import { referenceTargets, referenceKeys } from "@clowder/workflows/references";
import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { clusterUc, organizationProcedure, resourceReadMiddleware } from "../..";
import { assertEnvironmentAccess, canListReferenceTarget, hasScopeIn, scope } from "../../scopes";
import { resourceComposePrefix, resourceEnv, resourceEnvOrEmpty } from "@clowder/uncloud/compose";
import {
    canReadSecrets,
    HIDDEN_VALUE,
    hideEnvValues,
    hideSettings,
    hideSpecChanges,
    hideSpecValues,
} from "../../secrets";
import { templates } from "../../templates";
import { assertProjectVisible } from "./access";
import { getBoundGitRepository } from "../connections";
import { readComposeConfigFiles } from "../../resources/deployment";
import { buildProjectGraph, savedSpec, volumeGraph } from "../../project-graph";
import { digestKey, remember } from "../../remember";
import { readBranchConfigFiles } from "./git";
import { environmentIdInput } from "../../environments";
import { isPreview } from "../../environment-kind";
import { stagedPulls } from "@clowder/uncloud/compose-images";
import { previewCompose } from "@clowder/uncloud/preview";

// Only the latest graph per environment, since it holds the content of its configs.
const graphCache = new Map<
    string,
    { digest: string; graph: ReturnType<typeof buildProjectGraph> }
>();

// Reading a target's keys resolves its whole Compose file, and the picker lists every target.
const referenceKeyCache = new Map<string, ReturnType<typeof referenceKeys>>();

export const resourceGraphRouter = {
    // Services and same-project references for the project canvas; status comes from
    // `listResources`. Only resource ids leave the server, never `.env` values.
    getProjectGraph: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                environmentId: environmentIdInput,
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            await assertProjectVisible(db, organizationId, input.projectId);
            assertEnvironmentAccess(
                access,
                input.projectId,
                input.environmentId ?? input.projectId,
            );

            const inEnvironment = and(
                eq(resources.projectId, input.projectId),
                eq(resources.environmentId, input.environmentId ?? input.projectId),
            );

            const [cluster] = await db
                .select({
                    sidecarUrl: clusters.sidecarUrl,
                    sidecarToken: clusters.sidecarToken,
                    sidecarCertificate: clusters.sidecarCertificate,
                })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .where(eq(projects.id, input.projectId))
                .limit(1);

            // Hostless `x-ports` live on the cluster domain, left out while the sidecar is unreachable.
            // Kubernetes clusters have none.
            const uc = cluster ? clusterUc(cluster) : null;

            const domain = uc
                ? await uc
                      .GET("/api/v1/cluster/domain", { signal: AbortSignal.timeout(5_000) })
                      .then(({ data }) => data?.domain)
                      .catch(() => undefined)
                : undefined;

            // What each resource last deployed with, to tell which saved edits are not live yet.
            const lastDeploy = db
                .selectDistinctOn([deployments.resourceId], {
                    resourceId: deployments.resourceId,
                    env: resourceDeploymentInputs.env,
                    prefix: resourceDeploymentInputs.prefix,
                })
                .from(deployments)
                .innerJoin(
                    resourceDeploymentInputs,
                    eq(resourceDeploymentInputs.deploymentId, deployments.id),
                )
                .where(
                    and(
                        eq(deployments.name, "DeployResource"),
                        eq(deployments.status, "ready"),
                        inArray(
                            deployments.resourceId,
                            db.select({ id: resources.id }).from(resources).where(inEnvironment),
                        ),
                    ),
                )
                .orderBy(deployments.resourceId, ...liveDeploymentFirst)
                .as("last_deploy");

            // What each resource last shipped, live or not; a cancelled deploy shipped nothing.
            // Queued and running deploys have no finishedAt, so this orders by creation.
            const lastAttempt = db
                .selectDistinctOn([deployments.resourceId], {
                    resourceId: deployments.resourceId,
                    spec: deployments.spec,
                    env: resourceDeploymentInputs.env,
                    prefix: resourceDeploymentInputs.prefix,
                    configFiles: resourceDeploymentInputs.configFiles,
                    metadata: deployments.metadata,
                    status: deployments.status,
                })
                .from(deployments)
                .innerJoin(
                    resourceDeploymentInputs,
                    eq(resourceDeploymentInputs.deploymentId, deployments.id),
                )
                .where(
                    and(
                        eq(deployments.name, "DeployResource"),
                        ne(deployments.status, "cancelled"),
                        inArray(
                            deployments.resourceId,
                            db.select({ id: resources.id }).from(resources).where(inEnvironment),
                        ),
                    ),
                )
                .orderBy(deployments.resourceId, desc(deployments.createdAt))
                .as("last_attempt");

            const rows = await db
                .select({
                    id: resources.id,
                    slug: resources.slug,
                    environmentId: resources.environmentId,
                    namespace: environments.namespace,
                    type: resources.type,
                    spec: resources.spec,
                    draftSpec: resources.draftSpec,
                    draftConfigFiles: resources.draftConfigFiles,
                    draftPulls: resources.draftPulls,
                    pendingDelete: resources.pendingDelete,
                    imported: resources.imported,
                    settings: resources.settings,
                    gitSource: resources.gitSource,
                    gitConnectionId: resources.gitConnectionId,
                    deployedEnv: lastDeploy.env,
                    deployedPrefix: lastDeploy.prefix,
                    attemptedSpec: lastAttempt.spec,
                    attemptedEnv: lastAttempt.env,
                    attemptedPrefix: lastAttempt.prefix,
                    attemptedConfigFiles: lastAttempt.configFiles,
                    attemptedMetadata: lastAttempt.metadata,
                    attemptedStatus: lastAttempt.status,
                    managed: sql<boolean>`${clusterMonitoring.resourceId} is not null`,
                })
                .from(resources)
                .innerJoin(environments, eq(environments.id, resources.environmentId))
                .leftJoin(clusterMonitoring, eq(clusterMonitoring.resourceId, resources.id))
                .leftJoin(lastDeploy, eq(lastDeploy.resourceId, resources.id))
                .leftJoin(lastAttempt, eq(lastAttempt.resourceId, resources.id))
                .where(inEnvironment)
                .orderBy(asc(resources.createdAt));

            // Only read branch config files when a shipped override is no longer in the draft.
            const rowsNeedingConfig = rows.filter(
                (row) =>
                    row.gitSource !== null &&
                    (row.attemptedMetadata?.configOverrides ?? []).some(
                        (file) => !(file in (row.draftConfigFiles ?? {})),
                    ),
            );

            const branchConfigs = new Map<string, Record<string, string> | null>();
            const CONFIG_READ_CONCURRENCY = 5;

            for (
                let index = 0;
                index < rowsNeedingConfig.length;
                index += CONFIG_READ_CONCURRENCY
            ) {
                const batch = rowsNeedingConfig.slice(index, index + CONFIG_READ_CONCURRENCY);

                const results = await Promise.all(
                    batch.map(async (row) => {
                        const compose = row.spec?.trim() ? row.spec : (row.draftSpec ?? "");
                        const files = await readBranchConfigFiles(db, organizationId, row, compose);

                        return [row.id, files] as const;
                    }),
                );

                for (const [id, files] of results) branchConfigs.set(id, files);
            }

            // Sandboxes and volume cards have no Compose; their volume rows say what to draw.
            const disks = await db
                .select({
                    resourceId: resources.id,
                    volume: volumes.name,
                    sandbox: { slug: sandboxes.slug, image: sandboxes.image },
                })
                .from(resources)
                .leftJoin(sandboxes, eq(sandboxes.resourceId, resources.id))
                .innerJoin(
                    volumes,
                    or(eq(volumes.id, sandboxes.volumeId), eq(volumes.resourceId, resources.id)),
                )
                .where(inEnvironment);

            // A preview serves other domains, and names volumes differently, than its Compose says.
            const preview = await isPreview(db, input.environmentId ?? input.projectId);
            const shown = (spec: string | null) => (spec && preview ? previewCompose(spec) : spec);

            const place = {
                projectId: input.projectId,
                environmentId: input.environmentId ?? input.projectId,
            };

            const readable = canReadSecrets(access, place);

            // Hidden first, since a preview has its aliases written out.
            const hiddenSpec = (
                row: { spec: string | null; draftSpec: string | null },
                managed: boolean,
            ) => {
                const saved = savedSpec({
                    ...row,
                    draftSpec: managed ? (row.spec ?? row.draftSpec) : row.draftSpec,
                });

                return shown(saved && hideSpecValues(saved));
            };

            // Images and addresses are drawn with the Variables filled in.
            const filled = (env: string | null) =>
                readable || env === null ? env : hideEnvValues(env);

            const drawnRows = rows.map(
                ({
                    deployedEnv,
                    deployedPrefix,
                    attemptedSpec,
                    attemptedEnv,
                    attemptedPrefix,
                    attemptedConfigFiles,
                    attemptedMetadata,
                    attemptedStatus,
                    managed,
                    gitSource: _gitSource,
                    gitConnectionId: _gitConnectionId,
                    ...row
                }) => ({
                    ...row,
                    settings: readable
                        ? row.settings
                        : hideSettings(row.settings, (env) =>
                              hideEnvValues(env, attemptedEnv ?? undefined),
                          ),
                    visibleSpec: readable ? undefined : hiddenSpec(row, managed),
                    spec: shown(row.spec),
                    // System-managed resources roll out through InitializeCluster, never staged drafts.
                    draftSpec: shown(managed ? (row.spec ?? row.draftSpec) : row.draftSpec),
                    branchConfigFiles: branchConfigs.get(row.id),
                    deployed:
                        deployedPrefix === null
                            ? null
                            : { env: filled(deployedEnv), prefix: deployedPrefix },
                    attempted:
                        attemptedSpec === null || attemptedPrefix === null
                            ? null
                            : {
                                  spec: shown(attemptedSpec) ?? attemptedSpec,
                                  env: filled(attemptedEnv),
                                  prefix: attemptedPrefix,
                                  configFiles: attemptedConfigFiles ?? {},
                                  configOverrides: attemptedMetadata?.configOverrides ?? [],
                                  failed: attemptedStatus === "failed",
                              },
                }),
            );

            // Every open canvas asks again on each deployment event, mostly for the same rows. The rows
            // say which values this caller may see, so callers who see less never share an entry.
            const digest = digestKey({ rows: drawnRows, domain });
            const cacheKey = `${place.environmentId}:${readable}`;

            if (graphCache.get(cacheKey)?.digest !== digest) graphCache.delete(cacheKey);

            const { graph } = remember(graphCache, cacheKey, 100, () => ({
                digest,
                graph: buildProjectGraph(drawnRows, templates, domain),
            }));

            return {
                ...graph,
                // Which of a database's tools the panel offers: `queryPostgres` takes exec.
                databaseAccess: {
                    query: hasScopeIn(access, { domain: "resources", action: "exec" }, place),
                    write: hasScopeIn(access, { domain: "resources", action: "write" }, place),
                },
                resources: graph.resources.map((drawn) => {
                    const entry = readable
                        ? drawn
                        : {
                              ...drawn,
                              configs: drawn.configs.map((config) => ({
                                  ...config,
                                  content: config.content && HIDDEN_VALUE,
                              })),
                          };

                    const disk = disks.find((row) => row.resourceId === entry.id);

                    // A kept PersistentVolumeClaim's card is `<namespace>/<claim>`; the canvas
                    // names it by its claim, since volume names are part of node ids.
                    return disk
                        ? {
                              ...entry,
                              ...volumeGraph(disk.volume.split("/").at(-1) ?? "", disk.sandbox),
                          }
                        : entry;
                }),
            };
        }),

    // Railway's "Details" on staged changes: what is live next to what the next deploy ships.
    getPendingChanges: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .use(resourceReadMiddleware)
        .handler(async ({ context: { access, db, organizationId, resource } }) => {
            const edited = resource.draftConfigFiles ?? {};
            const { gitSource, gitConnectionId } = resource;

            const [live] = await db
                .select({
                    env: resourceDeploymentInputs.env,
                    prefix: resourceDeploymentInputs.prefix,
                    configFiles: resourceDeploymentInputs.configFiles,
                    metadata: deployments.metadata,
                })
                .from(deployments)
                .innerJoin(
                    resourceDeploymentInputs,
                    eq(resourceDeploymentInputs.deploymentId, deployments.id),
                )
                .where(
                    and(
                        eq(deployments.resourceId, resource.id),
                        eq(deployments.name, "DeployResource"),
                        eq(deployments.status, "ready"),
                    ),
                )
                .orderBy(...liveDeploymentFirst)
                .limit(1);

            const configFiles = new Set([
                ...Object.keys(edited),
                ...(live?.metadata?.configOverrides ?? []),
            ]);

            // What the synced commit has for each changed Git config file, in one fetch.
            const committed =
                configFiles.size && gitSource
                    ? await readComposeConfigFiles(
                          await getBoundGitRepository(
                              db,
                              organizationId,
                              gitConnectionId,
                              gitSource.repositoryUrl,
                              gitSource.branch,
                          ),
                          gitSource,
                          resource.draftSpec ?? resource.spec ?? "",
                      )
                    : {};

            // An unreadable `.env` shows as empty; the Variables page reports it.
            const env = resourceEnvOrEmpty(resource);

            const readable = canReadSecrets(access, resource);
            const liveSpec = resource.spec ?? "";
            const nextSpec = resource.draftSpec ?? liveSpec;
            const liveEnv = live?.env ?? "";

            return {
                firstDeploy: !resource.spec?.trim(),
                pulls: stagedPulls(resource.draftSpec, resource.draftPulls),
                compose: {
                    live: readable ? liveSpec : hideSpecValues(liveSpec),
                    next: readable ? nextSpec : hideSpecChanges(liveSpec, nextSpec),
                },
                env: {
                    live: readable ? liveEnv : hideEnvValues(liveEnv),
                    next: readable ? env : hideEnvValues(env, liveEnv),
                },
                configFiles: [...configFiles].flatMap((file) => {
                    const branch = committed[file] ?? "";
                    const liveText = live?.configFiles?.[file] ?? branch;
                    const next = edited[file] ?? branch;

                    if (liveText === next) return [];

                    return [
                        readable
                            ? { file, live: liveText, next }
                            : { file, live: "", next: HIDDEN_VALUE },
                    ];
                }),
                prefix: {
                    live: live?.prefix ?? null,
                    next: resourceComposePrefix(resource) ?? "",
                },
            };
        }),

    // Railway's "variables added by Railway": the built-ins this resource's Compose sees.
    listSystemVariables: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .use(resourceReadMiddleware)
        .handler(async ({ context: { access, db, resource } }) => {
            const saved = resource.draftSpec?.trim() ? resource.draftSpec : resource.spec;

            if (!saved?.trim()) return [];

            // An anchor may use a hidden value in a public domain too.
            const visible = canReadSecrets(access, resource) ? saved : hideSpecValues(saved);

            const compose = (await isPreview(db, resource.environmentId))
                ? previewCompose(visible)
                : visible;

            const [project] = await db
                .select({
                    name: projects.name,
                    sidecarUrl: clusters.sidecarUrl,
                    sidecarToken: clusters.sidecarToken,
                    sidecarCertificate: clusters.sidecarCertificate,
                })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .where(eq(projects.id, resource.projectId))
                .limit(1);

            if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

            // CLOWDER_DOMAIN is simply left out while the sidecar is unreachable, and on Kubernetes.
            const data = await clusterUc(project)
                ?.GET("/api/v1/cluster/domain", { signal: AbortSignal.timeout(5_000) })
                .then(({ data }) => data)
                .catch(() => undefined);

            const identity = {
                projectId: resource.projectId,
                projectName: project.name,
                resourceId: resource.id,
                resourceName: resource.name,
            };

            const list = (envText: string) =>
                composeSystemVariables(
                    compose,
                    envText,
                    resourceComposePrefix(resource),
                    data?.domain,
                    identity,
                );

            try {
                const env = resourceEnv(resource);

                // Public domains are built from Variables.
                return list(canReadSecrets(access, resource) ? env : hideEnvValues(env));
            } catch {
                // Broken Variables only cost the public domains built from them.
                try {
                    return list("");
                } catch {
                    return [];
                }
            }
        }),

    // Keys only: values never leave the server for autocomplete.
    listVariableReferences: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .use(resourceReadMiddleware)
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const [project] = await db
                .select({ clusterId: projects.clusterId })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .where(
                    and(
                        eq(projects.id, input.projectId),
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

            const targets = await referenceTargets(db, project.clusterId);

            return targets.flatMap((target) =>
                target.id === input.resourceId || !canListReferenceTarget(access, target)
                    ? []
                    : [
                          {
                              id: target.id,
                              name: target.name,
                              type: target.type,
                              projectId: target.projectId,
                              projectName: target.projectName,
                              keys: remember(referenceKeyCache, digestKey(target), 1000, () =>
                                  referenceKeys(target),
                              ),
                          },
                      ],
            );
        }),
};
