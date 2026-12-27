import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { deleteEmptyGroups } from "@clowder/db/groups";
import {
    clusters,
    type ClusterKind,
    deployments,
    projects,
    resourceGroups,
    resources,
} from "@clowder/db/schema/index";
import { resourceSlug } from "@clowder/db/slug";
import { referencedIds } from "../../resources/variables";
import { referenceResourceId, VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import { referencedResourceIds, referenceTargets } from "@clowder/workflows/references";
import { deployedInputs } from "../../backups/volumes";
import {
    assertEnvironmentAccess,
    assertReferenceTargetsAccessible,
    scope,
    type Access,
} from "../../scopes";
import { assertValuesStayHidden, hideFileError } from "../../secrets";
import { resourceComposePrefix, resourceEnv } from "@clowder/uncloud/compose";
import { unpinVolumeNames } from "@clowder/uncloud/compose-move";
import { renameObjects, retargetNamespace } from "@clowder/kubernetes/copy";
import { withoutExternalService } from "@clowder/kubernetes/databases";
import { namespaceOf } from "../../environment-kind";
import { ManifestError } from "@clowder/kubernetes/manifests";
import { composeResourceTypes } from "../../databases";

type Executor = Pick<Database, "select">;

type Resource = typeof resources.$inferSelect;

/** Where a copy lands; a project's production environment has the project's id. */
type Environment = { id: string; projectId: string };

const uuid = v.pipe(v.string(), v.uuid());

const transferInput = {
    projectId: uuid,
    resourceId: uuid,
    toProjectId: uuid,
};

const groupTransferInput = {
    projectId: uuid,
    groupId: uuid,
    toProjectId: uuid,
};

const copyName = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100));

async function editableProject(db: Executor, organizationId: string, projectId: string) {
    const [project] = await db
        .select({ id: projects.id, clusterId: projects.clusterId, kind: clusters.kind })
        .from(projects)
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(
            and(
                eq(projects.id, projectId),
                sql`${projects.isInternal} is not true`,
                eq(clusters.organizationId, organizationId),
            ),
        )
        .limit(1);

    if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

    return project;
}

// Compose only runs on Uncloud and manifests only on Kubernetes.
async function transferProjects(
    db: Executor,
    organizationId: string,
    projectId: string,
    toProjectId: string,
) {
    const from = await editableProject(db, organizationId, projectId);
    const to = await editableProject(db, organizationId, toProjectId);

    if (from.kind !== to.kind)
        throw new ORPCError("BAD_REQUEST", {
            message: "Resources can't be moved or copied between Uncloud and Kubernetes clusters.",
        });

    return { from, to };
}

const transferableTypes = [...composeResourceTypes, "manifests"];

// Buckets own provider keys, and sandboxes and volume cards hold data on their cluster; each has its own flow.
// An imported workload isn't Clowder's to copy: a copy would deploy another one.
function assertTransferable(resource: Resource) {
    if (resource.imported || !transferableTypes.some((type) => type === resource.type))
        throw new ORPCError("BAD_REQUEST", {
            message: `"${resource.name}" can't be moved or copied.`,
        });
}

async function lockedResource(db: Executor, projectId: string, resourceId: string) {
    const [resource] = await db
        .select()
        .from(resources)
        .where(and(eq(resources.id, resourceId), eq(resources.projectId, projectId)))
        .for("update");

    if (!resource) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

    assertTransferable(resource);

    return resource;
}

async function lockedGroup(db: Executor, projectId: string, groupId: string) {
    const lockMembers = () =>
        db
            .select()
            .from(resources)
            .where(and(eq(resources.groupId, groupId), eq(resources.projectId, projectId)))
            .orderBy(asc(resources.createdAt))
            .for("update");

    // Resources before their group, the order every membership change locks in, so none deadlock.
    await lockMembers();

    const [group] = await db
        .select()
        .from(resourceGroups)
        .where(and(eq(resourceGroups.id, groupId), eq(resourceGroups.projectId, projectId)))
        .for("update");

    if (!group) throw new ORPCError("NOT_FOUND", { message: "Group not found." });

    // Again under the group lock: a resource that joined while we waited for it comes along.
    const members = await lockMembers();

    members.forEach(assertTransferable);

    return { group, members };
}

/**
 * Why `${{resource.VAR}}` references would break on another cluster, since they only resolve
 * between resources of one cluster: what the resource reads and, for a move, who reads it.
 * `travelling` are the ids going along (the resource, or its whole group), which stay reachable.
 */
async function crossClusterIssue(
    db: Executor,
    clusterId: string,
    resource: Resource,
    travelling: string[],
    checkReaders: boolean,
) {
    if (referencedIds(resource).some((id) => !travelling.includes(id)))
        return `"${resource.name}" references other resources in its variables, and those only resolve on its current cluster.`;

    if (!checkReaders) return null;

    const others = await db
        .select({
            name: resources.name,
            type: resources.type,
            settings: resources.settings,
            spec: resources.spec,
            draftSpec: resources.draftSpec,
        })
        .from(resources)
        .innerJoin(projects, eq(resources.projectId, projects.id))
        .where(
            and(
                eq(projects.clusterId, clusterId),
                notInArray(resources.id, travelling),
                sql`${projects.isInternal} is not true`,
            ),
        );

    const reader = others.find((other) => referencedIds(other).includes(resource.id));

    return reader
        ? `"${reader.name}" references "${resource.name}", so it can't move to another cluster.`
        : null;
}

/**
 * Refuses taking references to values the caller can't read into another project, where they may be
 * allowed to deploy or open a shell. Someone whose permissions are the same everywhere gains nothing.
 */
async function assertReferencesTravel(
    db: Pick<Database, "execute" | "select">,
    access: Access,
    from: { id: string; clusterId: string },
    to: { id: string },
    members: Resource[],
    /** A move takes what's running along, with the Variables it was deployed with. */
    moving: boolean,
) {
    if (from.id === to.id || access.grants.every(({ targets }) => targets.scope === "all")) return;

    const travelling = new Set(members.map(({ id }) => id));
    const deployed = moving ? [...(await deployedInputs(db, [...travelling])).values()] : [];

    const ids = new Set([
        ...members.flatMap(referencedIds),
        ...deployed.flatMap(({ env }) => referencedResourceIds(env ?? "")),
    ]).difference(travelling);

    if (ids.size)
        assertReferenceTargetsAccessible(
            access,
            await referenceTargets(db, from.clusterId, [...ids]),
        );
}

/**
 * On Uncloud, its services stay on the old cluster and removal would only look on the new one. On
 * Kubernetes, its objects stay in the old project's namespace, and its volumes' data can't follow.
 * A deployed spec counts too: its deployment rows can be removed while it keeps running.
 */
async function assertNotDeployed(
    db: Executor,
    rows: { id: string; spec: string | null }[],
    kind: ClusterKind,
) {
    if (!rows.length) return;

    const [recorded] = await db
        .select({ id: deployments.id })
        .from(deployments)
        .where(
            inArray(
                deployments.resourceId,
                rows.map((row) => row.id),
            ),
        )
        .limit(1);

    if (recorded || rows.some((row) => row.spec?.trim()))
        throw new ORPCError("CONFLICT", {
            message:
                kind === "kubernetes"
                    ? "Copy it into the other project, deploy the copy, then delete this one."
                    : "It has been deployed on its current cluster. Copy it to the other project instead.",
        });
}

const RESOURCE_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;

/**
 * The spec a copy starts from. Manifests name resources by id in `{{ <id>.KEY }}` references and in
 * a database's external Service selector, so those point at the copies. With `prefix`, the copy
 * lands in its own environment, whose namespace already holds the original's object names.
 */
async function copiedSpec(
    db: Executor,
    resource: Resource,
    spec: string,
    copies: Map<string, string>,
    environmentId: string,
    prefix: string | null,
) {
    if (resource.type !== "manifests") return unpinVolumeNames(spec);

    // A copy starts closed: the original's load balancer already holds the port, and opening
    // another database to the internet is the user's call.
    const remapped = withoutExternalService(spec).replaceAll(
        RESOURCE_ID,
        (id) => copies.get(id.toLowerCase()) ?? id,
    );

    if (prefix === null) return retargetedSpec(db, resource, remapped, environmentId);

    const namespace = await namespaceOf(db, environmentId);

    try {
        return renameObjects(remapped, prefix, namespace);
    } catch (error) {
        if (!(error instanceof ManifestError)) throw error;

        throw new ORPCError("BAD_REQUEST", {
            message: `"${resource.name}" can't be copied into its own environment: ${error.message}`,
            cause: error,
        });
    }
}

/** Manifests that name their environment's namespace, pointed at `environmentId`'s. */
export async function retargetedSpec(
    db: Executor,
    resource: Resource,
    spec: string,
    environmentId: string,
) {
    return resource.type === "manifests"
        ? retargetNamespace(
              spec,
              await namespaceOf(db, resource.environmentId),
              await namespaceOf(db, environmentId),
          )
        : spec;
}

/**
 * The configuration as a new draft, never volume data. `copies` maps resource ids to their copies'.
 * A fork (`forkedFromId`) lands on the same cluster as the original, so its Compose names are
 * always prefixed: unprefixed ones would take over the original's services.
 */
export async function copyRow(
    db: Pick<Database, "insert" | "select">,
    id: string,
    resource: Resource,
    name: string,
    environment: Environment,
    groupId: string | null,
    copies: Map<string, string>,
    forkedFromId: string | null = null,
    forcePrefix = Boolean(forkedFromId),
) {
    // Its own names on the cluster, so the copy never takes over the original.
    const slug = resourceSlug(name);
    const spec = resource.draftSpec ?? resource.spec;

    const draftSpec =
        spec === null ? null : await copySpec(db, resource, spec, copies, environment.id, slug);

    const settings = remapReferences(resource.settings, copies);

    // Deploying the copy would push its own volume or object names into the original's Git file.
    const keepsGit = draftSpec === spec;

    const [copy] = await db
        .insert(resources)
        .values({
            id,
            name,
            slug,
            description: resource.description,
            icon: resource.icon,
            type: resource.type,
            draftSpec,
            settings:
                resource.type !== "manifests" &&
                (forkedFromId || (forcePrefix && !resourceComposePrefix(resource)))
                    ? Object.assign({}, settings, { prefixNames: true })
                    : settings,
            gitConnectionId: keepsGit ? resource.gitConnectionId : null,
            // A fork deploys only when applied, never on the next push.
            gitSource:
                keepsGit && resource.gitSource
                    ? {
                          ...resource.gitSource,
                          autoDeploy: forkedFromId ? false : resource.gitSource.autoDeploy,
                      }
                    : null,
            // Staged edits to its Git config files, which its deploy ships and commits on request.
            draftConfigFiles: keepsGit ? resource.draftConfigFiles : null,
            projectId: environment.projectId,
            environmentId: environment.id,
            groupId,
            forkedFromId,
        })
        .returning();

    return copy!;
}

/** The spec of a copy in `environmentId`; in the original's own environment its objects get `slug`'s names. */
export async function copySpec(
    db: Executor,
    resource: Resource,
    spec: string,
    copies: Map<string, string>,
    environmentId: string,
    slug: string,
) {
    const prefix = environmentId === resource.environmentId ? slug : null;

    return copiedSpec(db, resource, spec, copies, environmentId, prefix);
}

/** Points `{{ <id>.KEY }}` at the copies, so a copy reads its own variables and a copied group its own members'. */
export function remapReferences(settings: Resource["settings"], copies: Map<string, string>) {
    const env = resourceEnv({ settings });

    if (!env) return settings;

    // `resourceEnv` only returns text when settings is an object, so the rest is kept as is.
    return Object.assign({}, settings, {
        env: env.replaceAll(VARIABLE_REFERENCE, (reference, id: string, key: string) => {
            const copy = copies.get(referenceResourceId(id) ?? "");

            return copy ? `{{ ${copy}.${key} }}` : reference;
        }),
    });
}

export const resourceTransferRouter = {
    // On Uncloud its names come from its slug, never its project, so it keeps running as it is.
    moveResource: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.move", "resource", ["toProjectId"]))
        .input(v.object(transferInput))
        .handler(async ({ context: { access, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                if (input.toProjectId === input.projectId)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "The resource is already in that project.",
                    });

                const { from, to } = await transferProjects(
                    tx,
                    organizationId,
                    input.projectId,
                    input.toProjectId,
                );

                const resource = await lockedResource(tx, input.projectId, input.resourceId);
                assertEnvironmentAccess(access, from.id, resource.environmentId);
                assertEnvironmentAccess(access, to.id, to.id);
                assertValuesStayHidden(
                    access,
                    { projectId: from.id, environmentId: resource.environmentId },
                    {
                        projectId: to.id,
                        environmentId: to.id,
                    },
                );
                await assertReferencesTravel(tx, access, from, to, [resource], true);

                if (from.kind === "kubernetes" || from.clusterId !== to.clusterId)
                    await assertNotDeployed(tx, [resource], from.kind);

                if (from.clusterId !== to.clusterId) {
                    const issue = await crossClusterIssue(
                        tx,
                        from.clusterId,
                        resource,
                        [resource.id],
                        true,
                    );

                    if (issue) throw new ORPCError("CONFLICT", { message: issue });
                }

                // Groups belong to a project, so it arrives ungrouped, in production.
                const [moved] = await tx
                    .update(resources)
                    .set({
                        projectId: to.id,
                        environmentId: to.id,
                        forkedFromId: null,
                        groupId: null,
                        draftSpec:
                            resource.draftSpec &&
                            (await retargetedSpec(tx, resource, resource.draftSpec, to.id)),
                    })
                    .where(eq(resources.id, resource.id))
                    .returning();

                await deleteEmptyGroups(tx, [from.id]);

                return moved!;
            }),
        ),

    // Railway's Duplicate, into any project: the configuration as a new draft, never volume data.
    copyResource: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.copy", "resource", ["toProjectId", "name"]))
        .input(v.object({ ...transferInput, name: copyName }))
        .handler(async ({ context: { access, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const { from, to } = await transferProjects(
                    tx,
                    organizationId,
                    input.projectId,
                    input.toProjectId,
                );

                const resource = await lockedResource(tx, input.projectId, input.resourceId);
                assertEnvironmentAccess(access, from.id, resource.environmentId);
                assertEnvironmentAccess(
                    access,
                    to.id,
                    from.id === to.id ? resource.environmentId : to.id,
                );
                assertValuesStayHidden(
                    access,
                    { projectId: from.id, environmentId: resource.environmentId },
                    {
                        projectId: to.id,
                        environmentId: from.id === to.id ? resource.environmentId : to.id,
                    },
                );
                await assertReferencesTravel(tx, access, from, to, [resource], false);

                const issue =
                    from.clusterId === to.clusterId
                        ? null
                        : await crossClusterIssue(
                              tx,
                              from.clusterId,
                              resource,
                              [resource.id],
                              false,
                          );

                if (issue) throw new ORPCError("BAD_REQUEST", { message: issue });

                const id = randomUUID();

                // Within its project it stays in its environment; elsewhere it lands in production.
                const environmentId = from.id === to.id ? resource.environmentId : to.id;

                return copyRow(
                    tx,
                    id,
                    resource,
                    input.name,
                    { id: environmentId, projectId: to.id },
                    null,
                    new Map([[resource.id, id]]),
                    null,
                    from.clusterId === to.clusterId,
                ).catch((error) => {
                    throw hideFileError(access, resource, error);
                });
            }),
        ),

    // The group and everything in it, as they are; references between them keep resolving.
    moveGroup: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("group.move", "group", ["toProjectId"]))
        .input(v.object(groupTransferInput))
        .handler(async ({ context: { access, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                if (input.toProjectId === input.projectId)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "The group is already in that project.",
                    });

                const { from, to } = await transferProjects(
                    tx,
                    organizationId,
                    input.projectId,
                    input.toProjectId,
                );

                const { group, members } = await lockedGroup(tx, input.projectId, input.groupId);
                assertEnvironmentAccess(access, from.id, group.environmentId);
                assertEnvironmentAccess(access, to.id, to.id);
                assertValuesStayHidden(
                    access,
                    { projectId: from.id, environmentId: group.environmentId },
                    {
                        projectId: to.id,
                        environmentId: to.id,
                    },
                );
                await assertReferencesTravel(tx, access, from, to, members, true);
                const ids = members.map((member) => member.id);

                if (from.kind === "kubernetes" || from.clusterId !== to.clusterId)
                    await assertNotDeployed(tx, members, from.kind);

                if (from.clusterId !== to.clusterId) {
                    for (const member of members) {
                        const issue = await crossClusterIssue(
                            tx,
                            from.clusterId,
                            member,
                            ids,
                            true,
                        );

                        if (issue) throw new ORPCError("CONFLICT", { message: issue });
                    }
                }

                // Into the other project's production environment.
                const [moved] = await tx
                    .update(resourceGroups)
                    .set({ projectId: to.id, environmentId: to.id })
                    .where(eq(resourceGroups.id, group.id))
                    .returning();

                for (const member of members)
                    await tx
                        .update(resources)
                        .set({
                            projectId: to.id,
                            environmentId: to.id,
                            forkedFromId: null,
                            draftSpec:
                                member.draftSpec &&
                                (await retargetedSpec(tx, member, member.draftSpec, to.id)),
                        })
                        .where(eq(resources.id, member.id));

                return moved!;
            }),
        ),

    // Duplicate for a whole group: a new group of copies that reference each other.
    copyGroup: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("group.copy", "group", ["toProjectId", "name"]))
        .input(v.object({ ...groupTransferInput, name: copyName }))
        .handler(async ({ context: { access, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const { from, to } = await transferProjects(
                    tx,
                    organizationId,
                    input.projectId,
                    input.toProjectId,
                );

                const { group, members } = await lockedGroup(tx, input.projectId, input.groupId);
                assertEnvironmentAccess(access, from.id, group.environmentId);
                assertEnvironmentAccess(
                    access,
                    to.id,
                    from.id === to.id ? group.environmentId : to.id,
                );
                assertValuesStayHidden(
                    access,
                    { projectId: from.id, environmentId: group.environmentId },
                    {
                        projectId: to.id,
                        environmentId: from.id === to.id ? group.environmentId : to.id,
                    },
                );
                await assertReferencesTravel(tx, access, from, to, members, false);
                const ids = members.map((member) => member.id);

                if (from.clusterId !== to.clusterId)
                    for (const member of members) {
                        const issue = await crossClusterIssue(
                            tx,
                            from.clusterId,
                            member,
                            ids,
                            false,
                        );

                        if (issue) throw new ORPCError("BAD_REQUEST", { message: issue });
                    }

                // Within its project it stays in its environment; elsewhere it lands in production.
                const environment = {
                    id: from.id === to.id ? group.environmentId : to.id,
                    projectId: to.id,
                };

                const [copy] = await tx
                    .insert(resourceGroups)
                    .values({
                        id: randomUUID(),
                        projectId: to.id,
                        environmentId: environment.id,
                        name: input.name,
                        icon: group.icon,
                    })
                    .returning();

                // Ids first, so each copy's references can point at its siblings' copies.
                const copies = new Map(members.map((member) => [member.id, randomUUID()]));

                for (const member of members) {
                    await copyRow(
                        tx,
                        copies.get(member.id)!,
                        member,
                        member.name,
                        environment,
                        copy!.id,
                        copies,
                        null,
                        from.clusterId === to.clusterId,
                    ).catch((error) => {
                        throw hideFileError(access, member, error);
                    });
                }

                return copy!;
            }),
        ),
};
