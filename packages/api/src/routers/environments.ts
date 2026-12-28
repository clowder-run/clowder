import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { watchChannel } from "@clowder/db/channel";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import {
    clusters,
    deployments,
    environments,
    gitConnections,
    type GitProvider,
    projects,
    resourceDeploymentInputs,
    resourceGroups,
    resources,
} from "@clowder/db/schema/index";
import { keepEnvValues } from "@clowder/kubernetes/copy";
import { ManifestError } from "@clowder/kubernetes/manifests";
import { parseEnvLines, setEnvVariable } from "@clowder/config/env-lines";
import { prefixName, resourceComposePrefix, resourceEnv } from "@clowder/uncloud/compose";
import { and, asc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../audit";
import { organizationProcedure } from "..";
import { liveGrants } from "../grants";
import {
    accessFor,
    assertEnvironmentAccess,
    assertScope,
    assertWholeProjectAccess,
    canAccessEnvironment,
    canAccessProject,
    hasScopeIn,
    scope,
} from "../scopes";
import { assertValuesStayHidden, hideFileError } from "../secrets";
import { composeResourceTypes } from "../databases";
import { assertNamespaceFree, namespaceInput, removeAllResources } from "../environments";
import { registerGitWebhook } from "./connections";
import { hasClusterDomain } from "./resources/git";
import { composeServices } from "../project-graph";
import { cancellableStream, recheckAccess } from "../stream";
import { assertProjectVisible } from "./resources/access";
import { copyRow, copySpec, remapReferences } from "./resources/transfer";

type Executor = Pick<Database, "select">;

type Locking = Pick<Database, "select" | "selectDistinctOn" | "execute">;

type Resource = typeof resources.$inferSelect;

const uuid = v.pipe(v.string(), v.uuid());

export const environmentName = v.pipe(
    v.string(),
    v.trim(),
    v.minLength(1),
    v.maxLength(50),
    v.regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/u, "Use lowercase letters, digits and dashes."),
);

// What a fork copies: configuration only. Buckets, sandboxes and volumes hold data of their own.
const forkedTypes = [...composeResourceTypes, "manifests"];

/** Generic servers have no pull requests, and Bitbucket no labels to allow a preview with. */
export const withoutPreviews: GitProvider[] = ["generic", "bitbucket"];

async function editableEnvironment(
    db: Executor,
    organizationId: string,
    projectId: string,
    environmentId: string,
) {
    const [environment] = await db
        .select({
            id: environments.id,
            projectId: environments.projectId,
            name: environments.name,
            parentId: environments.parentId,
            pullRequest: environments.pullRequest,
            clusterId: projects.clusterId,
            clusterKind: clusters.kind,
        })
        .from(environments)
        .innerJoin(projects, eq(projects.id, environments.projectId))
        .innerJoin(clusters, eq(clusters.id, projects.clusterId))
        .where(
            and(
                eq(environments.id, environmentId),
                eq(environments.projectId, projectId),
                sql`${projects.isInternal} is not true`,
                eq(clusters.organizationId, organizationId),
            ),
        )
        .for("update", { of: environments });

    if (!environment) throw new ORPCError("NOT_FOUND", { message: "Environment not found." });

    return environment;
}

function serviceNames(compose: string | null) {
    try {
        return compose?.trim() ? composeServices(compose).map((service) => service.name) : [];
    } catch {
        return [];
    }
}

/**
 * The resource on the cluster whose service names `resource`'s would take over once deployed
 * unprefixed. Uncloud names are cluster-wide, so a forked resource has to keep its prefix then.
 * Both what each other resource would deploy and what its last deploy runs count.
 */
async function unprefixedCollision(db: Locking, clusterId: string, resource: Resource) {
    const own = new Set(serviceNames(resource.draftSpec ?? resource.spec));

    if (!own.size) return undefined;

    const running = await db
        .selectDistinctOn([deployments.resourceId], {
            name: resources.name,
            spec: deployments.spec,
            prefix: resourceDeploymentInputs.prefix,
        })
        .from(deployments)
        .innerJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .innerJoin(resources, eq(resources.id, deployments.resourceId))
        .where(
            and(
                eq(deployments.clusterId, clusterId),
                eq(deployments.name, "DeployResource"),
                eq(deployments.status, "ready"),
                ne(resources.id, resource.id),
            ),
        )
        .orderBy(deployments.resourceId, ...liveDeploymentFirst);

    const live = running.find((other) =>
        serviceNames(other.spec).some((name) =>
            own.has(prefixName(name, other.prefix || undefined)),
        ),
    );

    if (live) return live;

    const others = await db
        .select({
            name: resources.name,
            slug: resources.slug,
            settings: resources.settings,
            spec: resources.spec,
            draftSpec: resources.draftSpec,
        })
        .from(resources)
        .innerJoin(projects, eq(projects.id, resources.projectId))
        .where(
            and(
                eq(projects.clusterId, clusterId),
                ne(resources.id, resource.id),
                inArray(resources.type, composeResourceTypes),
            ),
        );

    return others.find((other) =>
        [other.spec, other.draftSpec].some((spec) =>
            serviceNames(spec).some((name) =>
                own.has(prefixName(name, resourceComposePrefix(other))),
            ),
        ),
    );
}

/** Refuses unprefixed names when another resource on the cluster already uses them. */
export async function assertPrefixFree(db: Locking, clusterId: string, resource: Resource) {
    if (resourceComposePrefix(resource)) return;

    // Two resources dropping their prefix at once would each miss the other's uncommitted change.
    await db.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`clowder/unprefixed/${clusterId}`}, 0))`,
    );

    const collision = await unprefixedCollision(db, clusterId, resource);

    if (collision)
        throw new ORPCError("CONFLICT", {
            message: `"${resource.name}" can't drop its name prefix: "${collision.name}" runs services with the same names on this cluster.`,
        });
}

/** Adds the variables `parent` has and `child` lacks; values `child` already set stay its own. */
function mergedSettings(child: Resource, parentSettings: Resource["settings"]) {
    const parentEnv = resourceEnv({ settings: parentSettings });

    if (!parentEnv) return child.settings;

    const childEnv = resourceEnv(child) ?? "";
    const known = new Set(parseEnvLines(childEnv).map((entry) => entry.key));

    let env = childEnv;

    for (const entry of parseEnvLines(parentEnv))
        if (!known.has(entry.key))
            env = setEnvVariable(env, entry.key, entry.value, entry.key, entry.quote === "'");

    return env === childEnv ? child.settings : Object.assign({}, child.settings, { env });
}

/**
 * Copies `parent`'s resources into `environment`: new ones are created, ones it forked before get
 * the parent's spec as a draft and its new variables, and ones whose original is gone are staged
 * for deletion. Nothing deploys; the canvas shows it all as staged changes.
 */
export async function pullFromParent(
    tx: Parameters<typeof removeAllResources>[0],
    environment: { id: string; projectId: string; clusterId: string },
    parentId: string,
) {
    const parentRows = await tx
        .select()
        .from(resources)
        .where(
            and(
                eq(resources.environmentId, parentId),
                inArray(resources.type, forkedTypes),
                // An imported workload isn't Clowder's to deploy, so a fork has no copy of it.
                eq(resources.imported, false),
            ),
        )
        .orderBy(asc(resources.createdAt));

    const children = await tx
        .select()
        .from(resources)
        .where(eq(resources.environmentId, environment.id))
        .for("update");

    const forks = new Map(
        children.flatMap((child) => (child.forkedFromId ? [[child.forkedFromId, child]] : [])),
    );

    // Ids first, so each copy's references point at the copies of what it references.
    const copies = new Map(
        parentRows.map((row) => [row.id, forks.get(row.id)?.id ?? randomUUID()]),
    );

    // A parent's group comes along once per environment, matched by name.
    const groups = await tx
        .select()
        .from(resourceGroups)
        .where(inArray(resourceGroups.environmentId, [parentId, environment.id]));

    // Two installs of a template have groups of the same name, so the resources already forked say
    // which is which. A name only decides for a group none of them is in.
    const groupIds = new Map(
        parentRows.flatMap((row) => {
            const forked = forks.get(row.id)?.groupId;

            return row.groupId && forked ? [[row.groupId, forked] as const] : [];
        }),
    );

    const taken = new Set(groupIds.values());

    // Parent ids to the ids of the new copies, which start where their originals sit on the canvas.
    const layout: Record<string, string> = {};

    for (const group of groups.filter((entry) => entry.environmentId === parentId)) {
        if (groupIds.has(group.id)) continue;

        const existing = groups.find(
            (entry) =>
                entry.environmentId === environment.id &&
                entry.name === group.name &&
                !taken.has(entry.id),
        );

        if (existing) {
            groupIds.set(group.id, existing.id);
            taken.add(existing.id);
            continue;
        }

        const id = randomUUID();

        groupIds.set(group.id, id);
        layout[group.id] = id;

        await tx.insert(resourceGroups).values({
            id,
            projectId: environment.projectId,
            environmentId: environment.id,
            name: group.name,
            icon: group.icon,
        });
    }

    for (const row of parentRows) {
        const child = forks.get(row.id);
        const groupId = row.groupId ? (groupIds.get(row.groupId) ?? null) : null;

        if (!child) {
            await copyRow(
                tx,
                copies.get(row.id)!,
                row,
                row.name,
                environment,
                groupId,
                copies,
                row.id,
            );
            layout[row.id] = copies.get(row.id)!;
            continue;
        }

        const spec = row.draftSpec ?? row.spec;

        const copied =
            spec === null
                ? null
                : await copySpec(tx, row, spec, copies, environment.id, child.slug);

        const current = child.draftSpec ?? child.spec;

        // Manifests keep their Variables in container env, so the fork's own values stay there.
        let draftSpec = copied ?? child.draftSpec;

        if (copied !== null && row.type === "manifests" && current?.trim())
            try {
                draftSpec = keepEnvValues(copied, current);
            } catch (error) {
                if (!(error instanceof ManifestError)) throw error;

                throw new ORPCError("BAD_REQUEST", {
                    message: `"${child.name}" can't sync: ${error.message}`,
                    cause: error,
                });
            }

        // The parent's Git inputs come along with its spec, so its config files match the commit.
        const git =
            row.gitSource && copied === spec
                ? {
                      gitConnectionId: row.gitConnectionId,
                      gitSource: {
                          ...row.gitSource,
                          autoDeploy: child.gitSource?.autoDeploy ?? false,
                      },
                      draftConfigFiles: row.draftConfigFiles,
                  }
                : {};

        const changes = {
            ...git,
            draftSpec,
            settings: mergedSettings(child, remapReferences(row.settings, copies)),
            pendingDelete: false,
        };

        await tx
            .update(resources)
            .set({
                ...changes,
                // Writing unchanged Variables back would encrypt them again and count as an edit.
                settings:
                    changes.settings === child.settings
                        ? sql`${resources.settings}`
                        : changes.settings,
            })
            .where(eq(resources.id, child.id));
        await assertPrefixFree(tx, environment.clusterId, { ...child, ...changes });
    }

    const gone = children.filter(
        (child) => child.forkedFromId !== null && !copies.has(child.forkedFromId),
    );

    if (gone.length)
        await tx
            .update(resources)
            .set({ pendingDelete: true })
            .where(
                inArray(
                    resources.id,
                    gone.map((child) => child.id),
                ),
            );

    await tx
        .update(projects)
        .set({
            canvasLayout: sql`coalesce(${projects.canvasLayout}, '{}'::jsonb) || coalesce((
                select jsonb_object_agg(pair.value, ${projects.canvasLayout} -> pair.key)
                from jsonb_each_text(${JSON.stringify(layout)}::jsonb) as pair
                where ${projects.canvasLayout} ? pair.key
            ), '{}'::jsonb)`,
            updatedAt: sql`${projects.updatedAt}`,
        })
        .where(eq(projects.id, environment.projectId));
}

/** Checked under the project's lock, which every create and rename of its environments takes. */
async function assertNameFree(db: Executor, projectId: string, name: string, renamed?: string) {
    const [taken] = await db
        .select({ id: environments.id })
        .from(environments)
        .where(
            and(
                eq(environments.projectId, projectId),
                eq(environments.name, name),
                renamed ? ne(environments.id, renamed) : undefined,
            ),
        );

    if (taken)
        throw new ORPCError("CONFLICT", {
            message: "This project already has an environment with that name.",
        });
}

function selectEnvironments(db: Executor, projectId: string) {
    return db
        .select({
            id: environments.id,
            name: environments.name,
            namespace: environments.namespace,
            parentId: environments.parentId,
            // Deploys a pull request, and goes away with it.
            isPreview: sql<boolean>`${environments.pullRequest} is not null`,
            // Pull requests get a fork of this one.
            hasPreviews: sql<boolean>`${projects.previewEnvironmentId} is not distinct from ${environments.id}`,
        })
        .from(environments)
        .innerJoin(projects, eq(projects.id, environments.projectId))
        .where(eq(environments.projectId, projectId))
        .orderBy(sql`${environments.id} <> ${environments.projectId}`, asc(environments.createdAt));
}

// Railway's environments: each is its own copy of the project's resources on the project's
// cluster. Production has the project's id; the others are empty or forked from another one.
export const environmentsRouter = {
    listEnvironments: organizationProcedure
        .meta(scope("environments", "read"))
        .input(v.object({ projectId: uuid }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            await assertProjectVisible(db, organizationId, input.projectId);

            const rows = await selectEnvironments(db, input.projectId);

            return rows.filter((env) => canAccessEnvironment(access, input.projectId, env.id));
        }),

    /** The list on subscribing, then again whenever one is created, renamed or deleted. */
    watchEnvironments: organizationProcedure
        .meta(scope("environments", "read"))
        .input(v.object({ projectId: uuid }))
        .handler(
            ({ context: { apiKey, db, organizationId, session }, input: { projectId }, signal }) =>
                cancellableStream(async function* (streamSignal) {
                    await assertProjectVisible(db, organizationId, projectId);

                    const checkAuth = async () => {
                        const access = accessFor(
                            (await liveGrants({ apiKey, db, session }, organizationId)) ?? [],
                            { domain: "environments", action: "read" },
                        );

                        if (!canAccessProject(access, projectId))
                            throw new ORPCError("FORBIDDEN", {
                                message: "You no longer have access to these environments.",
                            });

                        return access;
                    };

                    const auth = recheckAccess(async () => void (await checkAuth()));

                    try {
                        for await (const _change of watchChannel(db, "environment_changes", {
                            signal: AbortSignal.any([streamSignal, auth.signal]),
                            id: projectId,
                        })) {
                            // The stream outlives the check made when it opened.
                            const access = await checkAuth();

                            const list = (await selectEnvironments(db, projectId)).filter((env) =>
                                canAccessEnvironment(access, projectId, env.id),
                            );

                            // Only a deleted project has none, not even production.
                            if (list.length) yield list;
                        }
                    } finally {
                        auth.stop();
                    }
                }, signal),
        ),

    // Empty, or with `forkFromId` a copy of that environment's resources that can sync from it later.
    createEnvironment: organizationProcedure
        .meta(scope("environments", "write"))
        .meta(audit("environment.create", "environment"))
        .input(
            v.object({
                projectId: uuid,
                name: environmentName,
                forkFromId: v.optional(uuid),
                namespace: namespaceInput,
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            assertWholeProjectAccess(access, input.projectId);

            return db.transaction(async (tx) => {
                // Production's lock is the project's, for the name check.
                const production = await editableEnvironment(
                    tx,
                    organizationId,
                    input.projectId,
                    input.projectId,
                );

                const source = input.forkFromId
                    ? await editableEnvironment(
                          tx,
                          organizationId,
                          input.projectId,
                          input.forkFromId,
                      )
                    : production;

                if (input.forkFromId) {
                    const sourcePlace = { projectId: input.projectId, environmentId: source.id };

                    if (!hasScopeIn(access, { domain: "resources", action: "read" }, sourcePlace))
                        throw new ORPCError("FORBIDDEN", {
                            message: "You don't have access to the parent environment's resources.",
                        });
                }

                await assertNameFree(tx, input.projectId, input.name);

                await assertNamespaceFree(tx, source.clusterId, input.namespace);

                const [created] = await tx
                    .insert(environments)
                    .values({
                        id: randomUUID(),
                        projectId: input.projectId,
                        name: input.name,
                        parentId: input.forkFromId ? source.id : null,
                        namespace: input.namespace,
                    })
                    .returning();

                if (input.forkFromId)
                    await pullFromParent(
                        tx,
                        { ...created!, clusterId: source.clusterId },
                        source.id,
                    ).catch((error) => {
                        throw hideFileError(
                            access,
                            { projectId: input.projectId, environmentId: source.id },
                            error,
                        );
                    });

                return created!;
            });
        }),

    renameEnvironment: organizationProcedure
        .meta(scope("environments", "write"))
        .meta(audit("environment.rename", "environment", ["name"]))
        .input(v.object({ projectId: uuid, environmentId: uuid, name: environmentName }))
        .handler(async ({ context: { db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                await editableEnvironment(tx, organizationId, input.projectId, input.projectId);
                await editableEnvironment(tx, organizationId, input.projectId, input.environmentId);
                await assertNameFree(tx, input.projectId, input.name, input.environmentId);

                const [renamed] = await tx
                    .update(environments)
                    .set({ name: input.name })
                    .where(eq(environments.id, input.environmentId))
                    .returning();

                return renamed!;
            }),
        ),

    // Stages the parent's changes in the environment; deploying them is the usual apply.
    syncEnvironment: organizationProcedure
        .meta(scope("environments", "write"))
        .meta(audit("environment.sync", "environment"))
        .input(v.object({ projectId: uuid, environmentId: uuid }))
        .handler(async ({ context: { access, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const environment = await editableEnvironment(
                    tx,
                    organizationId,
                    input.projectId,
                    input.environmentId,
                );

                if (environment.pullRequest)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "A preview follows its pull request, so it doesn't sync.",
                    });

                if (!environment.parentId)
                    throw new ORPCError("BAD_REQUEST", {
                        message:
                            "Only a forked environment syncs, from the one it was forked from.",
                    });

                assertEnvironmentAccess(access, environment.projectId, environment.parentId);

                // The copies hold the parent's Variables, which its own readers may not be allowed to see.
                const parent = {
                    projectId: environment.projectId,
                    environmentId: environment.parentId,
                };

                if (!hasScopeIn(access, { domain: "resources", action: "read" }, parent))
                    throw new ORPCError("FORBIDDEN", {
                        message: "You don't have access to the parent environment's resources.",
                    });

                assertValuesStayHidden(access, parent, {
                    projectId: environment.projectId,
                    environmentId: environment.id,
                });

                // It may quote either one's manifests.
                await pullFromParent(tx, environment, environment.parentId).catch((error) => {
                    throw hideFileError(
                        access,
                        parent,
                        hideFileError(
                            access,
                            { projectId: environment.projectId, environmentId: environment.id },
                            error,
                        ),
                    );
                });

                return { id: environment.id };
            }),
        ),

    // Null turns them off: open previews stay until their pull requests close.
    setPreviewEnvironment: organizationProcedure
        .meta(scope("environments", "write"))
        .meta(audit("environment.set_previews", "environment"))
        .input(v.object({ projectId: uuid, environmentId: v.nullable(uuid) }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { projectId, environmentId } = input;
            assertWholeProjectAccess(access, projectId);

            const environment = await editableEnvironment(
                db,
                organizationId,
                projectId,
                environmentId ?? projectId,
            );

            if (!environmentId) {
                await db
                    .update(projects)
                    .set({ previewEnvironmentId: null, previewsEnabledAt: null })
                    .where(eq(projects.id, projectId));

                return { environmentId };
            }

            if (environment.pullRequest)
                throw new ORPCError("BAD_REQUEST", {
                    message: "A preview can't have previews of its own.",
                });

            if (environment.clusterKind !== "uncloud")
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "Pull request previews only run on Uncloud clusters.",
                });

            const repositories = await db
                .selectDistinct({
                    connectionId: gitConnections.id,
                    url: sql<string>`${resources.gitSource}->>'repositoryUrl'`,
                })
                .from(resources)
                .innerJoin(gitConnections, eq(gitConnections.id, resources.gitConnectionId))
                .where(
                    and(
                        eq(resources.environmentId, environmentId),
                        notInArray(gitConnections.provider, withoutPreviews),
                    ),
                );

            if (!repositories.length)
                throw new ORPCError("BAD_REQUEST", {
                    message: `"${environment.name}" has no resource from a Git connection with labelled pull requests. Add one first.`,
                });

            if (!(await hasClusterDomain(db, projectId)))
                throw new ORPCError("PRECONDITION_FAILED", {
                    message:
                        "Previews are served under the cluster's domain, and Clowder found none. Reserve one on the cluster page first.",
                });

            await db
                .update(projects)
                .set({ previewEnvironmentId: environmentId, previewsEnabledAt: new Date() })
                .where(eq(projects.id, projectId));

            // Never throws, and saving should not wait on the provider.
            for (const { connectionId, url } of repositories)
                void registerGitWebhook(db, organizationId, connectionId, url, true);

            return { environmentId };
        }),

    // Like deleting a project: its resources leave the cluster first. Production stays.
    deleteEnvironment: organizationProcedure
        .meta(scope("environments", "write"))
        .meta(audit("environment.delete", "environment", ["deleteVolumes"]))
        .input(
            v.object({
                projectId: uuid,
                environmentId: uuid,
                deleteVolumes: v.optional(v.boolean()),
            }),
        )
        .handler(async ({ context: { access, apiKey, db, organizationId }, input }) => {
            // Like deleting a project.
            if (input.deleteVolumes && !apiKey)
                assertScope(access.grants, { domain: "volumes", action: "write" });

            return db.transaction(async (tx) => {
                const environment = await editableEnvironment(
                    tx,
                    organizationId,
                    input.projectId,
                    input.environmentId,
                );

                if (environment.id === environment.projectId)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Production can't be deleted; delete the project instead.",
                    });

                await removeAllResources(
                    tx,
                    environment.clusterId,
                    eq(resources.environmentId, environment.id),
                    input.deleteVolumes ?? false,
                );

                // Environments forked from it lose their parent, so they no longer sync.
                await tx.delete(environments).where(eq(environments.id, environment.id));

                return { id: environment.id };
            });
        }),
};
