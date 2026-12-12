import { openapi } from "@orpc/openapi";
import { call, ORPCError } from "@orpc/server";
import { parseEnvLines, removeEnvVariable, setEnvVariable } from "@clowder/config/env-lines";
import type { Database } from "@clowder/db";
import {
    clusters,
    deployments,
    gitConnections,
    kubernetesClusters,
    projects,
    resources,
    type DeploymentStatus,
} from "@clowder/db/schema/index";
import {
    composeSystemVariables,
    resourceComposePrefix,
    resourceEnv,
} from "@clowder/uncloud/compose";
import { moveComposeEnvironment } from "@clowder/uncloud/compose-ports";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";
import { s3ConnectionInput, s3BucketName } from "@clowder/s3";

import { clusterUc, organizationProcedure as organizationScoped } from "./index";
import type { Context } from "./context";
import { bucketsRouter } from "./routers/buckets";
import { projectsRouter } from "./routers/projects";
import { resourcesRouter } from "./routers/resources";
import { editableResource } from "./routers/resources/access";
import { gitSourceInput, validateSpec } from "./routers/resources/git";
import { gitText } from "./routers/connections";
import { s3Router } from "./routers/s3";

/*
 * The versioned REST API for API keys, served at /api/v1. Its routes and response shapes are a
 * contract: Terraform and Alchemy providers are built on them, so change them only additively.
 * Each route wraps the procedure the app uses and maps its result to an explicit schema, so a new
 * column never leaks into a response.
 */

// API keys only: a session cookie is ambient, so accepting one would invite CSRF.
const organizationProcedure = organizationScoped.use(({ context, next }) => {
    if (!context.apiKey)
        throw new ORPCError("UNAUTHORIZED", {
            message: "Send a valid API key in the x-api-key header.",
        });

    return next();
});

const id = v.pipe(v.string(), v.uuid());

const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100));

const description = v.nullish(v.pipe(v.string(), v.trim(), v.maxLength(500)));

// Any name a `.env` file reads back as itself, so every name GET returns can be sent back.
const variableName = v.pipe(
    v.string(),
    v.check(
        (key) => parseEnvLines(`${key}=x`)[0]?.key === key,
        "A variable name can't be empty or hold =, #, spaces or line breaks.",
    ),
);

const variables = v.optional(
    v.pipe(
        v.record(variableName, v.string()),
        v.description(
            "Every Variable of the resource. Values interpolate like Compose at deploy: `${NAME}` reads another Variable and `$$` is a literal `$`.",
        ),
    ),
);

const deploymentStatus = v.picklist(["queued", "running", "ready", "failed", "cancelled"]);

const bucketStatus = v.picklist(["provisioning", "ready", "failed", "deleting"]);

const specNote =
    "A Compose `spec` without a Git source has its `environment` entries moved into `variables`, so the saved spec can differ from the one sent.";

// Uncloud resources are Compose; a database is Compose made from a template.
const resourceTypes = ["compose", "database", "manifests"] as const;

const clusterSchema = v.object({
    id,
    name: v.string(),
    kind: v.picklist(["uncloud", "kubernetes"]),
    distribution: v.nullable(v.string()),
    settingUp: v.boolean(),
    initializedAt: v.nullable(v.date()),
    createdAt: v.date(),
    updatedAt: v.date(),
});

const gitConnectionSchema = v.object({
    id,
    name: v.string(),
    provider: v.string(),
    serverUrl: v.string(),
    createdAt: v.date(),
    updatedAt: v.date(),
});

const projectSchema = v.object({
    id,
    name: v.string(),
    description: v.nullable(v.string()),
    clusterId: id,
    createdAt: v.date(),
    updatedAt: v.date(),
});

const gitSourceSchema = v.object({
    connectionId: id,
    repositoryUrl: v.string(),
    branch: v.string(),
    path: v.string(),
    revision: v.string(),
});

const resourceSchema = v.object({
    id,
    projectId: id,
    name: v.string(),
    description: v.nullable(v.string()),
    type: v.picklist(resourceTypes),
    /** The saved Compose file or manifests, deployed by the next deployment. */
    spec: v.nullable(v.string()),
    /** What the last successful deployment shipped. */
    deployedSpec: v.nullable(v.string()),
    variables: v.record(v.string(), v.string()),
    /**
     * The variables Clowder adds, like `<SERVICE>_INTERNAL_HOST` and `CLOWDER_DOMAIN`, as the
     * deployed spec (else the saved one) sees them. Read-only; a Variable of the same name wins.
     * Compose resources only.
     */
    builtins: v.record(v.string(), v.string()),
    git: v.nullable(gitSourceSchema),
    latestDeployment: v.nullable(v.object({ id, status: deploymentStatus })),
    createdAt: v.date(),
    updatedAt: v.date(),
});

const deploymentSchema = v.object({
    id,
    resourceId: v.nullable(id),
    status: deploymentStatus,
    progress: v.number(),
    error: v.nullable(v.string()),
    createdAt: v.date(),
    finishedAt: v.nullable(v.date()),
});

const s3ConnectionSchema = v.object({
    id,
    name: v.string(),
    provider: v.picklist(["generic", "rustfs", "r2"]),
    endpoint: v.string(),
    region: v.string(),
    forcePathStyle: v.boolean(),
    accountId: v.nullable(v.string()),
    updatedAt: v.date(),
});

const bucketSchema = v.object({
    id,
    projectId: id,
    name: v.string(),
    description: v.nullable(v.string()),
    connectionId: id,
    /** The bucket's name at the provider. */
    bucket: v.string(),
    endpoint: v.string(),
    region: v.string(),
    forcePathStyle: v.boolean(),
    status: bucketStatus,
    error: v.nullable(v.string()),
    quota: v.nullable(v.number()),
});

type Resource = typeof resources.$inferSelect;

/** An organization's resource of one of `types`, outside internal projects and Clowder's own stack. */
async function ownedResource(
    db: Database,
    organizationId: string,
    resourceId: string,
    types: readonly string[],
) {
    const [row] = await db
        .select({ resource: resources })
        .from(resources)
        .innerJoin(projects, eq(resources.projectId, projects.id))
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(
            and(
                eq(resources.id, resourceId),
                inArray(resources.type, [...types]),
                sql`${projects.isInternal} is not true`,
                eq(clusters.organizationId, organizationId),
                editableResource,
            ),
        )
        .limit(1);

    if (!row) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

    return row.resource;
}

function variablesOf(resource: Resource) {
    return Object.fromEntries(
        parseEnvLines(resourceEnv(resource)).map(({ key, value }) => [key, value]),
    );
}

/**
 * `env` holding exactly `variables`. Only changed lines are rewritten, so comments and quoting
 * survive: a single-quoted value keeps its `$` literal when the same value is sent back.
 */
function withVariables(env: string, variables: Record<string, string>) {
    const current = new Map(parseEnvLines(env).map(({ key, value }) => [key, value]));

    try {
        let text = env;

        for (const key of current.keys())
            if (!Object.hasOwn(variables, key)) text = removeEnvVariable(text, key);

        for (const [key, value] of Object.entries(variables))
            if (current.get(key) !== value) text = setEnvVariable(text, key, value);

        return text;
    } catch (error) {
        throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Invalid variable value.",
        });
    }
}

/** What a resource's Git snapshot checks expect: its draft and source as they are now. */
function snapshot(resource: Resource) {
    const { gitConnectionId: connectionId, gitSource: source } = resource;

    return {
        projectId: resource.projectId,
        resourceId: resource.id,
        expectedSpec: resource.draftSpec,
        expectedSource:
            connectionId && source
                ? {
                      connectionId,
                      repositoryUrl: source.repositoryUrl,
                      branch: source.branch,
                      path: source.path,
                      revision: source.revision,
                  }
                : null,
    };
}

/** Whether `git` names the repository file the resource already reads. */
function sameGitSource(resource: Resource, git: v.InferOutput<typeof gitSourceInput>) {
    const source = resource.gitSource;

    return (
        resource.gitConnectionId === git.connectionId &&
        source?.repositoryUrl === git.repositoryUrl &&
        source.branch === git.branch &&
        source.path === git.path
    );
}

/** A project's name and its cluster's domain, left out like the dashboard does when the sidecar doesn't answer. */
async function builtinContext(db: Database, projectId: string) {
    const [project] = await db
        .select({
            name: projects.name,
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
        })
        .from(projects)
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(eq(projects.id, projectId))
        .limit(1);

    const domain = await clusterUc(project!)
        ?.GET("/api/v1/cluster/domain", { signal: AbortSignal.timeout(5_000) })
        .then(({ data }) => data?.domain)
        .catch(() => undefined);

    return { projectName: project!.name, domain };
}

/** Like the dashboard's "variables added by Clowder", from what runs, as references read it. */
function builtinVariables(row: Resource, projectName: string, domain?: string) {
    const compose = row.spec ?? row.draftSpec;

    if (row.type === "manifests" || !compose?.trim()) return {};

    const identity = {
        projectId: row.projectId,
        projectName,
        resourceId: row.id,
        resourceName: row.name,
    };

    const list = (envText: string) =>
        composeSystemVariables(compose, envText, resourceComposePrefix(row), domain, identity);

    let system: ReturnType<typeof list> = [];

    try {
        system = list(resourceEnv(row));
    } catch {
        // Broken Variables only cost the public domains built from them.
        try {
            system = list("");
        } catch {
            // A spec that doesn't parse has no services; deploying it reports why.
        }
    }

    return Object.fromEntries(system.map(({ key, value }) => [key, value]));
}

async function publicResources(db: Database, rows: Resource[]) {
    const latest = rows.length
        ? await db
              .selectDistinctOn([deployments.resourceId], {
                  resourceId: deployments.resourceId,
                  id: deployments.id,
                  status: sql<DeploymentStatus>`${deployments.status}`,
              })
              .from(deployments)
              .where(
                  and(
                      inArray(
                          deployments.resourceId,
                          rows.map((row) => row.id),
                      ),
                      eq(deployments.name, "DeployResource"),
                  ),
              )
              .orderBy(deployments.resourceId, desc(deployments.createdAt))
        : [];

    const deployment = new Map(latest.map(({ resourceId, ...row }) => [resourceId, row]));

    // Callers pass one project's rows, so this asks the sidecar once.
    const contexts = new Map<string, Awaited<ReturnType<typeof builtinContext>>>();

    for (const { projectId } of rows)
        if (!contexts.has(projectId)) contexts.set(projectId, await builtinContext(db, projectId));

    return rows.map((row) => ({
        id: row.id,
        projectId: row.projectId,
        name: row.name,
        description: row.description,
        // SAFETY: callers only select rows whose type is one of resourceTypes.
        type: row.type as (typeof resourceTypes)[number],
        spec: row.draftSpec,
        deployedSpec: row.spec,
        variables: variablesOf(row),
        builtins: builtinVariables(
            row,
            contexts.get(row.projectId)!.projectName,
            contexts.get(row.projectId)!.domain,
        ),
        git: snapshot(row).expectedSource,
        latestDeployment: deployment.get(row.id) ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    }));
}

async function getPublicResource(db: Database, organizationId: string, resourceId: string) {
    const resource = await ownedResource(db, organizationId, resourceId, resourceTypes);
    const [row] = await publicResources(db, [resource]);

    return row!;
}

function clusterRows(db: Database, organizationId: string, clusterId?: string) {
    return db
        .select({
            id: clusters.id,
            name: clusters.name,
            kind: clusters.kind,
            distribution: kubernetesClusters.distribution,
            settingUp: sql<boolean>`${clusters.provisioning} is not null`,
            initializedAt: clusters.initializedAt,
            createdAt: clusters.createdAt,
            updatedAt: clusters.updatedAt,
        })
        .from(clusters)
        .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
        .where(
            and(
                eq(clusters.organizationId, organizationId),
                clusterId === undefined ? undefined : eq(clusters.id, clusterId),
            ),
        )
        .orderBy(asc(clusters.createdAt));
}

async function getPublicProject(context: Context, projectId: string) {
    const project = await call(projectsRouter.getProject, { projectId }, { context });

    if (project.isInternal) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

    return project;
}

async function getPublicBucket(context: Context, organizationId: string, bucketId: string) {
    const resource = await ownedResource(context.db, organizationId, bucketId, ["bucket"]);

    const bucket = await call(
        bucketsRouter.get,
        { projectId: resource.projectId, resourceId: resource.id },
        { context },
    );

    return {
        id: resource.id,
        projectId: resource.projectId,
        name: resource.name,
        description: resource.description,
        connectionId: bucket.connection.id,
        bucket: bucket.name,
        endpoint: bucket.connection.endpoint,
        region: bucket.connection.region,
        forcePathStyle: bucket.connection.forcePathStyle,
        status: bucket.status,
        error: bucket.error,
        quota: bucket.quota,
    };
}

async function getS3Connection(context: Context, connectionId: string) {
    return call(s3Router.get, { connectionId }, { context });
}

export const publicRouter = {
    clusters: {
        list: organizationProcedure
            .meta(openapi({ method: "GET", path: "/clusters", tags: ["Clusters"] }))
            .output(v.array(clusterSchema))
            .handler(({ context: { db, organizationId } }) => clusterRows(db, organizationId)),

        get: organizationProcedure
            .meta(openapi({ method: "GET", path: "/clusters/{clusterId}", tags: ["Clusters"] }))
            .input(v.object({ clusterId: id }))
            .output(clusterSchema)
            .handler(async ({ context: { db, organizationId }, input }) => {
                const [cluster] = await clusterRows(db, organizationId, input.clusterId);

                if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

                return cluster;
            }),
    },

    gitConnections: {
        list: organizationProcedure
            .meta(openapi({ method: "GET", path: "/git-connections", tags: ["Git connections"] }))
            .output(v.array(gitConnectionSchema))
            .handler(({ context: { db, organizationId } }) =>
                db
                    .select({
                        id: gitConnections.id,
                        name: gitConnections.name,
                        provider: gitConnections.provider,
                        serverUrl: gitConnections.serverUrl,
                        createdAt: gitConnections.createdAt,
                        updatedAt: gitConnections.updatedAt,
                    })
                    .from(gitConnections)
                    .where(eq(gitConnections.organizationId, organizationId))
                    .orderBy(asc(gitConnections.name)),
            ),
    },

    projects: {
        list: organizationProcedure
            .meta(openapi({ method: "GET", path: "/projects", tags: ["Projects"] }))
            .output(v.array(projectSchema))
            .handler(({ context }) => call(projectsRouter.listProjects, undefined, { context })),

        create: organizationProcedure
            .meta(
                openapi({
                    method: "POST",
                    path: "/projects",
                    successStatus: 201,
                    tags: ["Projects"],
                }),
            )
            .input(v.object({ name, description, clusterId: id }))
            .output(projectSchema)
            .handler(async ({ context, input }) => {
                const created = await call(
                    projectsRouter.createProject,
                    { ...input, description: input.description ?? undefined },
                    { context },
                );

                return getPublicProject(context, created.id!);
            }),

        get: organizationProcedure
            .meta(openapi({ method: "GET", path: "/projects/{projectId}", tags: ["Projects"] }))
            .input(v.object({ projectId: id }))
            .output(projectSchema)
            .handler(({ context, input }) => getPublicProject(context, input.projectId)),

        // Fields left out keep their value; a null description clears it.
        update: organizationProcedure
            .meta(openapi({ method: "PATCH", path: "/projects/{projectId}", tags: ["Projects"] }))
            .input(v.object({ projectId: id, name: v.optional(name), description }))
            .output(projectSchema)
            .handler(async ({ context, input }) => {
                const current = await getPublicProject(context, input.projectId);

                await call(
                    projectsRouter.updateProject,
                    {
                        projectId: current.id,
                        name: input.name ?? current.name,
                        description:
                            (input.description === undefined
                                ? current.description
                                : input.description) ?? undefined,
                    },
                    { context },
                );

                return getPublicProject(context, current.id);
            }),

        // Removes every resource of the project from its cluster, then the project.
        delete: organizationProcedure
            .meta(openapi({ method: "DELETE", path: "/projects/{projectId}", tags: ["Projects"] }))
            .input(v.object({ projectId: id }))
            .output(v.object({ id }))
            .handler(({ context, input }) =>
                call(projectsRouter.deleteProject, input, { context }),
            ),
    },

    resources: {
        list: organizationProcedure
            .meta(
                openapi({
                    method: "GET",
                    path: "/projects/{projectId}/resources",
                    tags: ["Resources"],
                }),
            )
            .input(v.object({ projectId: id }))
            .output(v.array(resourceSchema))
            .handler(async ({ context, input }) => {
                const project = await getPublicProject(context, input.projectId);

                const rows = await context.db
                    .select()
                    .from(resources)
                    .where(
                        and(
                            eq(resources.projectId, project.id),
                            inArray(resources.type, [...resourceTypes]),
                        ),
                    )
                    .orderBy(asc(resources.createdAt));

                return publicResources(context.db, rows);
            }),

        create: organizationProcedure
            .meta(
                openapi({
                    method: "POST",
                    path: "/projects/{projectId}/resources",
                    successStatus: 201,
                    tags: ["Resources"],
                    description: `\`spec\` is a Compose file, or manifests on a Kubernetes cluster; \`git\` reads it from a repository instead. Nothing runs until a deployment is created. ${specNote}`,
                }),
            )
            .input(
                v.object({
                    projectId: id,
                    name,
                    description,
                    spec: v.optional(gitText),
                    git: v.optional(gitSourceInput),
                    variables,
                }),
            )
            .output(resourceSchema)
            .handler(async ({ context, input }) => {
                const project = await getPublicProject(context, input.projectId);
                const manifests = project.clusterKind === "kubernetes";

                // Checked before creating, so a refused request leaves nothing behind.
                if (manifests && Object.keys(input.variables ?? {}).length)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Manifests resources have no Variables.",
                    });

                if (input.spec !== undefined) validateSpec(input.spec, manifests);

                // The Variables a pasted Compose file starts with: its `environment`, moved there.
                const env =
                    input.variables && !manifests
                        ? withVariables(
                              input.spec ? moveComposeEnvironment(input.spec, "").env : "",
                              input.variables,
                          )
                        : undefined;

                const created = await call(
                    resourcesRouter.createResource,
                    {
                        projectId: project.id,
                        name: input.name,
                        description: input.description ?? undefined,
                        type: manifests ? "manifests" : "compose",
                        git: input.git,
                        ...(manifests ? { manifests: input.spec } : { compose: input.spec }),
                    },
                    { context },
                );

                if (env !== undefined)
                    await call(
                        resourcesRouter.updateVariables,
                        { projectId: project.id, resourceId: created!.id, env },
                        { context },
                    );

                return getPublicResource(context.db, context.organizationId, created!.id);
            }),

        get: organizationProcedure
            .meta(openapi({ method: "GET", path: "/resources/{resourceId}", tags: ["Resources"] }))
            .input(v.object({ resourceId: id }))
            .output(resourceSchema)
            .handler(({ context: { db, organizationId }, input }) =>
                getPublicResource(db, organizationId, input.resourceId),
            ),

        update: organizationProcedure
            .meta(
                openapi({
                    method: "PATCH",
                    path: "/resources/{resourceId}",
                    tags: ["Resources"],
                    description: `Saves changes for the next deployment. Fields left out keep their value; \`git: null\` detaches the Git source, and \`variables\` replaces every Variable. Each part saves on its own, so a failed part leaves the ones before it saved. ${specNote}`,
                }),
            )
            .input(
                v.object({
                    resourceId: id,
                    name: v.optional(name),
                    description,
                    spec: v.optional(gitText),
                    git: v.nullish(gitSourceInput),
                    variables,
                }),
            )
            .output(resourceSchema)
            .handler(async ({ context, input }) => {
                const { db, organizationId } = context;

                let resource = await ownedResource(
                    db,
                    organizationId,
                    input.resourceId,
                    resourceTypes,
                );

                const manifests = resource.type === "manifests";

                // Providers send their whole configuration, so values equal to the saved ones
                // are no changes. Re-setting the same Git source would re-import it and reset its
                // draft and auto-deploy.
                const newName = input.name === resource.name ? undefined : input.name;

                const newDescription =
                    input.description === undefined ||
                    (input.description || null) === resource.description
                        ? undefined
                        : input.description;

                const newGit =
                    input.git === null
                        ? resource.gitSource
                            ? null
                            : undefined
                        : input.git && sameGitSource(resource, input.git)
                          ? undefined
                          : input.git;

                // Detaching keeps the spec saved, so a Compose `environment` moves into Variables.
                const newSpec =
                    input.spec === resource.draftSpec && newGit !== null ? undefined : input.spec;

                const fromGit =
                    newGit === undefined ? Boolean(resource.gitSource) : Boolean(newGit);

                // API keys can't commit a draft to Git, so it could never be deployed.
                if (newSpec !== undefined && fromGit)
                    throw new ORPCError("BAD_REQUEST", {
                        message:
                            "This resource's spec comes from Git. Commit to its branch, or send git: null to detach it.",
                    });

                // Checked before any part saves. Like updateComposeSpec, a Compose spec without Git
                // moves its `environment` into the Variables that `variables` then replaces.
                if (newSpec !== undefined) validateSpec(newSpec, manifests);

                const baseEnv =
                    newSpec !== undefined && !manifests
                        ? moveComposeEnvironment(newSpec, resourceEnv(resource)).env
                        : resourceEnv(resource);

                const env = input.variables && withVariables(baseEnv, input.variables);
                const newEnv = env === baseEnv ? undefined : env;

                // Their details and Variables have no editor yet; see composeResourceTypes.
                if (
                    manifests &&
                    (newEnv !== undefined || newName !== undefined || newDescription !== undefined)
                )
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Manifests resources only take spec and git changes.",
                    });

                if (newGit === null)
                    resource = await call(resourcesRouter.detachGitSource, snapshot(resource), {
                        context,
                    });

                if (newGit)
                    resource = await call(
                        resourcesRouter.setGitSource,
                        { ...snapshot(resource), ...newGit },
                        { context },
                    );

                if (newSpec !== undefined)
                    resource = await call(
                        resourcesRouter.updateComposeSpec,
                        { ...snapshot(resource), spec: newSpec },
                        { context },
                    );

                if (newEnv !== undefined)
                    await call(
                        resourcesRouter.updateVariables,
                        { projectId: resource.projectId, resourceId: resource.id, env: newEnv },
                        { context },
                    );

                if (newName !== undefined || newDescription !== undefined)
                    await call(
                        resourcesRouter.updateDetails,
                        {
                            projectId: resource.projectId,
                            resourceId: resource.id,
                            name: input.name ?? resource.name,
                            description:
                                (input.description === undefined
                                    ? resource.description
                                    : input.description) ?? undefined,
                            icon: resource.icon ?? undefined,
                        },
                        { context },
                    );

                return getPublicResource(db, organizationId, resource.id);
            }),

        // Removes the resource's services from its cluster, then the resource. Volumes stay.
        delete: organizationProcedure
            .meta(
                openapi({ method: "DELETE", path: "/resources/{resourceId}", tags: ["Resources"] }),
            )
            .input(v.object({ resourceId: id }))
            .output(v.object({ id }))
            .handler(async ({ context, input }) => {
                const resource = await ownedResource(
                    context.db,
                    context.organizationId,
                    input.resourceId,
                    resourceTypes,
                );

                await call(
                    resourcesRouter.deleteResource,
                    { projectId: resource.projectId, resourceIds: [resource.id] },
                    { context },
                );

                return { id: resource.id };
            }),

        // Deploys the saved spec and Variables. Poll the deployment until it is ready or failed.
        deploy: organizationProcedure
            .meta(
                openapi({
                    method: "POST",
                    path: "/resources/{resourceId}/deployments",
                    successStatus: 201,
                    tags: ["Deployments"],
                }),
            )
            .input(v.object({ resourceId: id, recreate: v.optional(v.boolean(), false) }))
            .output(v.object({ id, status: deploymentStatus }))
            .handler(async ({ context, input }) => {
                const resource = await ownedResource(
                    context.db,
                    context.organizationId,
                    input.resourceId,
                    resourceTypes,
                );

                return call(
                    resourcesRouter.deploy,
                    {
                        projectId: resource.projectId,
                        resourceId: resource.id,
                        recreate: input.recreate,
                    },
                    { context },
                );
            }),
    },

    deployments: {
        get: organizationProcedure
            .meta(
                openapi({
                    method: "GET",
                    path: "/deployments/{deploymentId}",
                    tags: ["Deployments"],
                }),
            )
            .input(v.object({ deploymentId: id }))
            .output(deploymentSchema)
            .handler(async ({ context: { db, organizationId }, input }) => {
                const [deployment] = await db
                    .select({
                        id: deployments.id,
                        resourceId: deployments.resourceId,
                        status: sql<DeploymentStatus>`${deployments.status}`,
                        progress: deployments.progress,
                        error: deployments.error,
                        createdAt: deployments.createdAt,
                        finishedAt: deployments.finishedAt,
                    })
                    .from(deployments)
                    // Resource deploys outside internal projects; cluster setup runs stay private.
                    .innerJoin(resources, eq(deployments.resourceId, resources.id))
                    .innerJoin(projects, eq(resources.projectId, projects.id))
                    .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                    .where(
                        and(
                            eq(deployments.id, input.deploymentId),
                            eq(deployments.name, "DeployResource"),
                            sql`${projects.isInternal} is not true`,
                            eq(clusters.organizationId, organizationId),
                        ),
                    )
                    .limit(1);

                if (!deployment)
                    throw new ORPCError("NOT_FOUND", { message: "Deployment not found." });

                return deployment;
            }),
    },

    s3Connections: {
        list: organizationProcedure
            .meta(openapi({ method: "GET", path: "/s3-connections", tags: ["S3 connections"] }))
            .output(v.array(s3ConnectionSchema))
            .handler(({ context }) => call(s3Router.list, undefined, { context })),

        // Secrets are write-only: no response ever includes them.
        create: organizationProcedure
            .meta(
                openapi({
                    method: "POST",
                    path: "/s3-connections",
                    successStatus: 201,
                    tags: ["S3 connections"],
                }),
            )
            .input(v.object({ name, connection: s3ConnectionInput }))
            .output(s3ConnectionSchema)
            .handler(({ context, input }) => call(s3Router.create, input, { context })),

        get: organizationProcedure
            .meta(
                openapi({
                    method: "GET",
                    path: "/s3-connections/{connectionId}",
                    tags: ["S3 connections"],
                }),
            )
            .input(v.object({ connectionId: id }))
            .output(s3ConnectionSchema)
            .handler(({ context, input }) => getS3Connection(context, input.connectionId)),

        // Leave the secrets out to keep the saved ones; changing the endpoint or account needs them.
        replace: organizationProcedure
            .meta(
                openapi({
                    method: "PUT",
                    path: "/s3-connections/{connectionId}",
                    tags: ["S3 connections"],
                }),
            )
            .input(v.object({ connectionId: id, name, connection: s3ConnectionInput }))
            .output(s3ConnectionSchema)
            .handler(async ({ context, input }) => {
                const { version } = await getS3Connection(context, input.connectionId);

                return call(s3Router.update, { ...input, version }, { context });
            }),

        // Refused while buckets provisioned from the connection remain.
        delete: organizationProcedure
            .meta(
                openapi({
                    method: "DELETE",
                    path: "/s3-connections/{connectionId}",
                    tags: ["S3 connections"],
                }),
            )
            .input(v.object({ connectionId: id }))
            .output(v.object({ id }))
            .handler(async ({ context, input }) => {
                const { version } = await getS3Connection(context, input.connectionId);

                await call(s3Router.remove, { ...input, version }, { context });

                return { id: input.connectionId };
            }),
    },

    buckets: {
        // Provisioning runs in the background: poll the bucket until it is ready or failed.
        create: organizationProcedure
            .meta(
                openapi({
                    method: "POST",
                    path: "/projects/{projectId}/buckets",
                    successStatus: 201,
                    tags: ["Buckets"],
                }),
            )
            .input(
                v.object({
                    projectId: id,
                    connectionId: id,
                    name,
                    bucket: s3BucketName,
                    description,
                }),
            )
            .output(bucketSchema)
            .handler(async ({ context, input }) => {
                const { id: bucketId } = await call(
                    bucketsRouter.create,
                    { ...input, description: input.description ?? undefined },
                    { context },
                );

                return getPublicBucket(context, context.organizationId, bucketId);
            }),

        get: organizationProcedure
            .meta(openapi({ method: "GET", path: "/buckets/{bucketId}", tags: ["Buckets"] }))
            .input(v.object({ bucketId: id }))
            .output(bucketSchema)
            .handler(({ context, input }) =>
                getPublicBucket(context, context.organizationId, input.bucketId),
            ),

        // A null quota removes the limit. Needs a ready bucket.
        update: organizationProcedure
            .meta(openapi({ method: "PATCH", path: "/buckets/{bucketId}", tags: ["Buckets"] }))
            .input(
                v.object({
                    bucketId: id,
                    quota: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
                }),
            )
            .output(bucketSchema)
            .handler(async ({ context, input }) => {
                const bucket = await getPublicBucket(
                    context,
                    context.organizationId,
                    input.bucketId,
                );

                await call(
                    bucketsRouter.setQuota,
                    { projectId: bucket.projectId, resourceId: bucket.id, quota: input.quota },
                    { context },
                );

                return { ...bucket, quota: input.quota };
            }),

        // Deletes the bucket at its provider in the background; it is gone once GET returns 404.
        delete: organizationProcedure
            .meta(openapi({ method: "DELETE", path: "/buckets/{bucketId}", tags: ["Buckets"] }))
            .input(v.object({ bucketId: id }))
            .output(v.object({ id, status: v.literal("deleting") }))
            .handler(async ({ context, input }) => {
                const bucket = await getPublicBucket(
                    context,
                    context.organizationId,
                    input.bucketId,
                );

                await call(
                    bucketsRouter.remove,
                    { projectId: bucket.projectId, resourceId: bucket.id },
                    { context },
                );

                return { id: bucket.id, status: "deleting" as const };
            }),

        credentials: organizationProcedure
            .meta(
                openapi({
                    method: "GET",
                    path: "/buckets/{bucketId}/credentials",
                    tags: ["Buckets"],
                }),
            )
            .input(v.object({ bucketId: id }))
            .output(v.object({ accessKey: v.string(), secretKey: v.string() }))
            .handler(async ({ context, input }) => {
                const bucket = await ownedResource(
                    context.db,
                    context.organizationId,
                    input.bucketId,
                    ["bucket"],
                );

                return call(
                    bucketsRouter.credentials,
                    { projectId: bucket.projectId, resourceId: bucket.id },
                    { context },
                );
            }),
    },
};
