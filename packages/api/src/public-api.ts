import { openapi } from "@orpc/openapi";
import { call, ORPCError } from "@orpc/server";
import { parseEnvLines } from "@clowder/config/env-lines";
import type { Database } from "@clowder/db";
import { liveDeploymentFirst, newestDeploymentFirst } from "@clowder/db/deployments";
import {
    clusters,
    deployments,
    environments,
    gitConnections,
    kubernetesClusters,
    projects,
    resourceDeploymentInputs,
    resources,
    type DeploymentStatus,
} from "@clowder/db/schema/index";
import {
    ComposeVariableError,
    composeSystemVariables,
    resourceComposePrefix,
    resourceEnv,
    resourceEnvOrEmpty,
    hasUnreadableEnv,
} from "@clowder/uncloud/compose";
import { moveComposeEnvironment } from "@clowder/uncloud/compose-ports";
import {
    referencedResourceIds,
    reachableTargets,
    referenceTargets,
    resolveReferences,
    type ReferenceTarget,
} from "@clowder/workflows/references";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";
import { s3ConnectionInput, s3ExistingBucketName } from "@clowder/s3";

import { clusterUc, organizationProcedure as organizationScoped } from "./index";
import type { Context } from "./context";
import { namespaceInput } from "./environments";
import {
    allowedEnvironmentsCondition,
    assertEnvironmentAccess,
    assertProjectAccess,
    assertWholeProjectAccess,
    canReadReferenceTarget,
    scope,
    type Access,
} from "./scopes";
import {
    assertNothingHidden,
    assertSpecVisible,
    canReadSecrets,
    HIDDEN_VALUE,
    hideEnvValues,
    hideSpecValues,
    hideValue,
    hidesValues,
    shownDraft,
    shownEnv,
    restoreComments,
    restoreHiddenValues,
    withVariables,
} from "./secrets";
import { bucketsRouter } from "./routers/buckets";
import { environmentName, environmentsRouter } from "./routers/environments";
import { projectsRouter } from "./routers/projects";
import { resourcesRouter } from "./routers/resources";
import { editableResource, visibleResource } from "./routers/resources/access";
import { gitSourceInput, gitTarget, validateSpec } from "./routers/resources/git";
import { gitText } from "./routers/connections";
import { s3Router } from "./routers/s3";
import {
    BUILT_IN_IMAGE,
    runtimeName,
    sandboxCpus,
    sandboxEnv,
    sandboxImageReference,
    sandboxMemory,
    sandboxesRouter,
    sandboxSlug,
    sandboxTtlSeconds,
    type SandboxSummary,
} from "./routers/sandboxes";

/*
 * The versioned REST API for API keys, served at /api/v1. Its routes and response shapes are a
 * contract: Terraform and Alchemy providers are built on them, so change them only additively.
 * Each route wraps the procedure the app uses and maps its result to an explicit schema, so a new
 * column never leaks into a response.
 */

// Each route declares the errors it can return, so the spec lists them and generated SDKs
// (distilled's among them) type them. A thrown ORPCError with a declared code is sent as declared.
const UNAUTHORIZED = {
    message: "Send a valid API key in the x-api-key header or as a Bearer token.",
};

const FORBIDDEN = {
    message: "This API key doesn't have permission for this action.",
};

const BAD_REQUEST = { message: "The request is invalid." };

const NOT_FOUND = { message: "Not found." };

const CONFLICT = { message: "The request conflicts with the current state." };

const PRECONDITION_FAILED = { message: "The cluster isn't ready for this." };

// Git reads and pushes fail with these when the Git host does.
const BAD_GATEWAY = { message: "The cluster, Git host or S3 provider didn't answer." };

const TIMEOUT = { message: "The Git host took too long to answer." };

const PAYLOAD_TOO_LARGE = { message: "The Git repository exceeds Clowder's limits." };

// Marks a secret for SDKs generated from the spec, which then redact it.
const sensitive = v.metadata<Record<string, string>, { "x-sensitive": true }>({
    "x-sensitive": true,
});

const sensitiveString = v.metadata<string, { "x-sensitive": true }>({
    "x-sensitive": true,
});

// API keys only: a session cookie is ambient, so accepting one would invite CSRF.
const organizationProcedure = organizationScoped
    .errors({ UNAUTHORIZED, FORBIDDEN })
    .use(({ context, next }) => {
        if (!context.apiKey) throw new ORPCError("UNAUTHORIZED", UNAUTHORIZED);

        return next();
    });

type AccessContext = Context & { access: Access };

/** Context for internal appRouter calls after the outer /api/v1 route checked its own scope. */
function internalContext(context: Context): Context {
    return { ...context, skipScopeCheck: true };
}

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
        sensitive,
        v.description(
            "Every Variable of the resource. Values interpolate like Compose at deploy: `${NAME}` reads another Variable and `$$` is a literal `$`.",
        ),
    ),
);

const deploymentStatus = v.picklist(["queued", "running", "ready", "failed", "cancelled"]);

const bucketStatus = v.picklist(["provisioning", "ready", "failed", "deleting"]);

const sandboxStatus = v.picklist(["provisioning", "running", "stopped", "failed", "destroying"]);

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

const namespace = v.pipe(
    v.nullable(v.string()),
    v.description("The Kubernetes namespace picked when creating it; null for a generated one."),
);

const projectSchema = v.object({
    id,
    name: v.string(),
    description: v.nullable(v.string()),
    clusterId: id,
    namespace,
    createdAt: v.date(),
    updatedAt: v.date(),
});

const environmentSchema = v.object({
    /** Production's is its project's. */
    id,
    projectId: id,
    name: v.string(),
    namespace,
});

const gitSourceSchema = v.object({
    /** Null for a public repository. */
    connectionId: v.nullable(id),
    repositoryUrl: v.string(),
    branch: v.string(),
    path: v.string(),
    revision: v.string(),
});

const resourceSchema = v.object({
    id,
    projectId: id,
    /** The project environment it belongs to; production's id is the project's. */
    environmentId: id,
    name: v.string(),
    description: v.nullable(v.string()),
    icon: v.nullable(v.string()),
    type: v.picklist(resourceTypes),
    /** The saved Compose file or manifests, deployed by the next deployment. */
    spec: v.nullable(v.string()),
    /** What the last successful deployment shipped. */
    deployedSpec: v.nullable(v.string()),
    variables: v.pipe(v.record(v.string(), v.string()), sensitive),
    /**
     * Whether the key lacks the Secrets permission, so `spec`, `deployedSpec` and `variables` show
     * `(hidden)` for any value they hold. A Variable sent back that way keeps its value.
     */
    valuesHidden: v.boolean(),
    /**
     * The variables Clowder adds, like `<SERVICE>_INTERNAL_HOST` and `CLOWDER_DOMAIN`, as the
     * deployed spec (else the saved one) sees them. Read-only; a Variable of the same name wins.
     * Compose resources only.
     */
    // Resolved `{{ id.KEY }}` references can carry another resource's secrets.
    builtins: v.pipe(v.record(v.string(), v.string()), sensitive),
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
    provider: v.picklist(["generic", "rustfs", "r2", "hippius"]),
    endpoint: v.string(),
    region: v.string(),
    forcePathStyle: v.boolean(),
    accountId: v.nullable(v.string()),
    bucket: v.nullable(v.string()),
    updatedAt: v.date(),
});

const bucketSchema = v.object({
    id,
    projectId: id,
    /** The project environment it belongs to; production's id is the project's. */
    environmentId: id,
    name: v.string(),
    description: v.nullable(v.string()),
    connectionId: id,
    /** The bucket's name at the provider. */
    bucket: v.string(),
    /** Whether Clowder created the bucket and may delete it when empty; false for imported buckets. */
    managed: v.boolean(),
    endpoint: v.string(),
    region: v.string(),
    forcePathStyle: v.boolean(),
    status: bucketStatus,
    error: v.nullable(v.string()),
    quota: v.nullable(v.number()),
});

const sandboxSchema = v.object({
    id,
    projectId: id,
    /** The project environment it belongs to; production's id is the project's. */
    environmentId: id,
    slug: v.string(),
    clusterId: v.nullable(id),
    machine: v.nullable(v.string()),
    image: v.string(),
    status: sandboxStatus,
    sshHost: v.nullable(v.string()),
    sshPort: v.nullable(v.number()),
    sshCommand: v.nullable(v.string()),
    hasPassword: v.boolean(),
    runtime: v.nullable(v.string()),
    cpus: v.nullable(v.number()),
    memory: v.nullable(v.string()),
    ephemeral: v.boolean(),
    expiresAt: v.nullable(v.date()),
    createdAt: v.date(),
});

const sandboxExecResultSchema = v.object({
    exitCode: v.number(),
    stdout: v.string(),
    stderr: v.string(),
    truncated: v.boolean(),
});

type Resource = typeof resources.$inferSelect;

/**
 * An organization's resource of one of `types`, outside internal projects and Clowder's own stack.
 * `editable` also leaves out imported workloads, which Clowder only shows.
 */
async function ownedResource(
    context: Pick<AccessContext, "access" | "db">,
    organizationId: string,
    resourceId: string,
    types: readonly string[],
    access: "visible" | "editable",
) {
    const [row] = await context.db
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
                access === "editable" ? editableResource : visibleResource,
            ),
        )
        .limit(1);

    if (!row) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

    assertEnvironmentAccess(context.access, row.resource.projectId, row.resource.environmentId);

    return row.resource;
}

function variablesOf(resource: Resource) {
    return Object.fromEntries(
        parseEnvLines(resourceEnvOrEmpty(resource)).map(({ key, value }) => [key, value]),
    );
}

/** What a resource's Git snapshot checks expect: its draft and source as they are now. */
function snapshot(access: Access, resource: Resource) {
    const { gitConnectionId: connectionId, gitSource: source } = resource;

    return {
        projectId: resource.projectId,
        resourceId: resource.id,
        expectedSpec: canReadSecrets(access, resource) ? resource.draftSpec : shownDraft(resource),
        expectedSource: source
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

/**
 * Whether `git` names the repository file the resource already reads. An app source's path is
 * compared as resolved, so `./` re-sent never re-imports it over its edited Compose file.
 */
function sameGitSource(resource: Resource, git: v.InferOutput<typeof gitSourceInput>) {
    const source = resource.gitSource;

    return (
        resource.gitConnectionId === git.connectionId &&
        source?.repositoryUrl === git.repositoryUrl &&
        source.branch === git.branch &&
        (source.path === git.path || (source.app === true && source.path === gitTarget(git.path)))
    );
}

/** A project's name and its cluster's domain, left out like the dashboard does when the sidecar doesn't answer. */
async function builtinContext(db: Database, projectId: string) {
    const [project] = await db
        .select({
            name: projects.name,
            clusterId: projects.clusterId,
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

    return { projectName: project!.name, clusterId: project!.clusterId, domain };
}

/**
 * What the `{{ id.KEY }}` references in `envText` resolve to, as a deploy resolves them, so a
 * public domain built from one is kept. None when they can't resolve; deploying reports why.
 */
function builtinReferences(
    all: ReferenceTarget[],
    resourceId: string,
    envText: string,
    domain: string | undefined,
    access: Access,
) {
    try {
        const ids = referencedResourceIds(envText);

        if (!ids.length) return undefined;

        const targets = reachableTargets(all, ids);

        if (targets.some((target) => !canReadReferenceTarget(access, target, resourceId)))
            return undefined;

        return resolveReferences(envText, targets, domain, resourceId);
    } catch (error) {
        if (error instanceof ComposeVariableError) return undefined;

        throw error;
    }
}

/** What a deployment ran: its Compose, naming prefix (empty when unprefixed) and env. */
type DeployInputs = { spec: string | null; env: string | null; prefix: string };

/** The Variables a resource runs with, their values hidden from callers who can't read them. */
function runningEnv(row: Resource, live: DeployInputs | undefined, access: Access) {
    const stored = live ? (live.env ?? "") : resourceEnvOrEmpty(row);

    return canReadSecrets(access, row) ? stored : hideEnvValues(stored);
}

/** Like the dashboard's "variables added by Clowder", from what runs, as references read it. */
function builtinVariables(
    row: Resource,
    context: Awaited<ReturnType<typeof builtinContext>>,
    live: DeployInputs | undefined,
    targets: ReferenceTarget[],
    access: Access,
) {
    const { projectName, domain } = context;
    // The live spec and the inputs it shipped with come from one deployment row, so a deploy
    // finishing meanwhile can't pair one deploy's services with another's names.
    const written = live?.spec ?? row.spec ?? row.draftSpec;

    if (row.type === "manifests" || !written?.trim()) return {};

    // An anchor may use a hidden value in a public domain too.
    const compose = canReadSecrets(access, row) ? written : hideSpecValues(written);

    const identity = {
        projectId: row.projectId,
        projectName,
        resourceId: row.id,
        resourceName: row.name,
    };

    // Public domains are built from Variables.
    const envText = runningEnv(row, live, access);
    const references = builtinReferences(targets, row.id, envText, domain, access);

    const list = (env: string) =>
        composeSystemVariables(
            compose,
            env,
            live ? live.prefix : resourceComposePrefix(row),
            domain,
            identity,
            references,
        );

    let system: ReturnType<typeof list> = [];

    try {
        system = list(envText);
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

/** A resource's specs and Variables, whose values take their own permission. */
function visibleValues(row: Resource, access: Access) {
    const variables = variablesOf(row);

    if (canReadSecrets(access, row))
        return { spec: row.draftSpec, deployedSpec: row.spec, variables, valuesHidden: false };

    return {
        spec: row.draftSpec && hideSpecValues(row.draftSpec),
        deployedSpec: row.spec && hideSpecValues(row.spec),
        variables: Object.fromEntries(
            Object.entries(variables).map(([key, value]) => [key, hideValue(value)]),
        ),
        valuesHidden: true,
    };
}

async function publicResources(db: Database, rows: Resource[], access: Access) {
    const ids = rows.map((row) => row.id);

    // One index lookup per resource, here and below: `distinct on` reads its whole history.
    const newest = db
        .select({
            id: deployments.id,
            status: sql<DeploymentStatus>`${deployments.status}`.as("status"),
        })
        .from(deployments)
        .where(
            and(eq(deployments.resourceId, resources.id), eq(deployments.name, "DeployResource")),
        )
        .orderBy(newestDeploymentFirst)
        .limit(1)
        .as("newest");

    const latest = ids.length
        ? await db
              .select({ resourceId: resources.id, id: newest.id, status: newest.status })
              .from(resources)
              .innerJoinLateral(newest, sql`true`)
              .where(inArray(resources.id, ids))
        : [];

    const deployment = new Map(latest.map(({ resourceId, ...row }) => [resourceId, row]));

    const live = db
        .select({
            spec: deployments.spec,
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
                eq(deployments.resourceId, resources.id),
                eq(deployments.name, "DeployResource"),
                eq(deployments.status, "ready"),
            ),
        )
        .orderBy(...liveDeploymentFirst)
        .limit(1)
        .as("live");

    const lastReady = ids.length
        ? await db
              .select({
                  resourceId: resources.id,
                  spec: live.spec,
                  env: live.env,
                  prefix: live.prefix,
              })
              .from(resources)
              .innerJoinLateral(live, sql`true`)
              .where(inArray(resources.id, ids))
        : [];

    const deployedInputs = new Map(lastReady.map(({ resourceId, ...row }) => [resourceId, row]));

    const [first] = rows;

    if (!first) return [];

    // Callers pass one project's rows, so its context and what they reference are asked once.
    const context = await builtinContext(db, first.projectId);

    const referenced = new Set(
        rows.flatMap((row) =>
            referencedResourceIds(runningEnv(row, deployedInputs.get(row.id), access)),
        ),
    );

    const targets = referenced.size
        ? await referenceTargets(db, context.clusterId, [...referenced])
        : [];

    return rows.map((row) => ({
        id: row.id,
        projectId: row.projectId,
        environmentId: row.environmentId,
        name: row.name,
        description: row.description,
        icon: row.icon,
        // SAFETY: callers only select rows whose type is one of resourceTypes.
        type: row.type as (typeof resourceTypes)[number],
        ...visibleValues(row, access),
        builtins: builtinVariables(row, context, deployedInputs.get(row.id), targets, access),
        git: snapshot(access, row).expectedSource,
        latestDeployment: deployment.get(row.id) ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    }));
}

async function getPublicResource(
    context: Pick<AccessContext, "access" | "db">,
    organizationId: string,
    resourceId: string,
) {
    const resource = await ownedResource(
        context,
        organizationId,
        resourceId,
        resourceTypes,
        "visible",
    );

    const [row] = await publicResources(context.db, [resource], context.access);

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

/** Adds each project's namespace, which is its production environment's. */
async function withNamespaces<Project extends { id: string }>(db: Database, list: Project[]) {
    const rows = await db
        .select({ id: environments.id, namespace: environments.namespace })
        .from(environments)
        .where(
            inArray(
                environments.id,
                list.map((project) => project.id),
            ),
        );

    const namespaces = new Map(rows.map((row) => [row.id, row.namespace]));

    return list.map((project) => ({ ...project, namespace: namespaces.get(project.id) ?? null }));
}

async function getPublicProject(context: AccessContext, projectId: string) {
    assertProjectAccess(context.access, projectId);

    const project = await call(
        projectsRouter.getProject,
        { projectId },
        { context: internalContext(context) },
    );

    if (project.isInternal) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

    const [found] = await withNamespaces(context.db, [project]);

    return found!;
}

async function getPublicEnvironment(
    context: Pick<AccessContext, "access" | "db">,
    organizationId: string,
    environmentId: string,
) {
    const [environment] = await context.db
        .select({
            id: environments.id,
            projectId: environments.projectId,
            name: environments.name,
            namespace: environments.namespace,
        })
        .from(environments)
        .innerJoin(projects, eq(environments.projectId, projects.id))
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(
            and(
                eq(environments.id, environmentId),
                sql`${projects.isInternal} is not true`,
                eq(clusters.organizationId, organizationId),
            ),
        );

    if (!environment) throw new ORPCError("NOT_FOUND", { message: "Environment not found." });

    assertEnvironmentAccess(context.access, environment.projectId, environment.id);

    return environment;
}

async function getPublicBucket(context: AccessContext, organizationId: string, bucketId: string) {
    const resource = await ownedResource(context, organizationId, bucketId, ["bucket"], "visible");

    const bucket = await call(
        bucketsRouter.get,
        { projectId: resource.projectId, resourceId: resource.id },
        { context: internalContext(context) },
    );

    return {
        id: resource.id,
        projectId: resource.projectId,
        environmentId: resource.environmentId,
        name: resource.name,
        description: resource.description,
        connectionId: bucket.connection.id,
        bucket: bucket.name,
        managed: bucket.managed,
        endpoint: bucket.connection.endpoint,
        region: bucket.connection.region,
        forcePathStyle: bucket.connection.forcePathStyle,
        status: bucket.status,
        error: bucket.error,
        quota: bucket.quota,
    };
}

async function getS3Connection(context: Context, connectionId: string) {
    return call(s3Router.get, { connectionId }, { context: internalContext(context) });
}

function formatPublicSandbox(row: SandboxSummary) {
    return {
        id: row.resourceId,
        projectId: row.projectId,
        environmentId: row.environmentId,
        slug: row.slug,
        clusterId: row.clusterId,
        machine: row.machine,
        image: row.image,
        status: row.status,
        sshHost: row.sshHost,
        sshPort: row.sshPort,
        sshCommand: row.sshHost && row.sshPort ? `ssh -p ${row.sshPort} root@${row.sshHost}` : null,
        hasPassword: row.hasPassword,
        runtime: row.runtime,
        cpus: row.cpus,
        memory: row.memory,
        ephemeral: row.ephemeral,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
    };
}

async function getPublicSandbox(context: AccessContext, organizationId: string, sandboxId: string) {
    const resource = await ownedResource(
        context,
        organizationId,
        sandboxId,
        ["sandbox"],
        "visible",
    );

    const sandbox = await call(
        sandboxesRouter.get,
        { projectId: resource.projectId, resourceId: resource.id },
        { context: internalContext(context) },
    );

    return formatPublicSandbox(sandbox);
}

export const publicRouter = {
    clusters: {
        list: organizationProcedure
            .meta(scope("clusters", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/clusters",
                    summary: "List clusters",
                    tags: ["Clusters"],
                }),
            )
            .output(v.array(clusterSchema))
            .handler(({ context: { db, organizationId } }) => clusterRows(db, organizationId)),

        get: organizationProcedure
            .meta(scope("clusters", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/clusters/{clusterId}",
                    summary: "Get a cluster",
                    tags: ["Clusters"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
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
            .meta(scope("git_connections", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/git-connections",
                    summary: "List Git connections",
                    tags: ["Git connections"],
                }),
            )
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
            .meta(scope("projects", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/projects",
                    summary: "List projects",
                    tags: ["Projects"],
                }),
            )
            .output(v.array(projectSchema))
            .handler(async ({ context }) =>
                withNamespaces(
                    context.db,
                    await call(projectsRouter.listProjects, undefined, {
                        context: internalContext(context),
                    }),
                ),
            ),

        create: organizationProcedure
            .meta(scope("projects", "write", { orgWideOnly: true }))
            .meta(
                openapi({
                    method: "POST",
                    path: "/projects",
                    summary: "Create a project",
                    successStatus: 201,
                    tags: ["Projects"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, PRECONDITION_FAILED })
            .input(v.object({ name, description, clusterId: id, namespace: namespaceInput }))
            .output(projectSchema)
            .handler(async ({ context, input }) => {
                const created = await call(
                    projectsRouter.createProject,
                    { ...input, description: input.description ?? undefined },
                    { context: internalContext(context) },
                );

                return getPublicProject(context, created.id!);
            }),

        get: organizationProcedure
            .meta(scope("projects", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/projects/{projectId}",
                    summary: "Get a project",
                    tags: ["Projects"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ projectId: id }))
            .output(projectSchema)
            .handler(({ context, input }) => getPublicProject(context, input.projectId)),

        // Fields left out keep their value; a null description clears it.
        update: organizationProcedure
            .meta(scope("projects", "write"))
            .meta(
                openapi({
                    method: "PATCH",
                    path: "/projects/{projectId}",
                    summary: "Update a project",
                    tags: ["Projects"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ projectId: id, name: v.optional(name), description }))
            .output(projectSchema)
            .handler(async ({ context, input }) => {
                assertWholeProjectAccess(context.access, input.projectId);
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
                    { context: internalContext(context) },
                );

                return getPublicProject(context, current.id);
            }),

        // Removes every resource of the project from its cluster, then the volumes they left
        // behind, with their data, then the project.
        delete: organizationProcedure
            .meta(scope("projects", "write"))
            .meta(
                openapi({
                    method: "DELETE",
                    path: "/projects/{projectId}",
                    summary: "Delete a project",
                    tags: ["Projects"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, PRECONDITION_FAILED, BAD_GATEWAY })
            .input(v.object({ projectId: id }))
            .output(v.object({ id }))
            .handler(({ context, input }) => {
                assertWholeProjectAccess(context.access, input.projectId);

                return call(
                    projectsRouter.deleteProject,
                    { ...input, deleteVolumes: true },
                    { context: internalContext(context) },
                );
            }),
    },

    environments: {
        // Production first.
        list: organizationProcedure
            .meta(scope("environments", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/projects/{projectId}/environments",
                    summary: "List environments",
                    tags: ["Environments"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ projectId: id }))
            .output(v.array(environmentSchema))
            .handler(async ({ context, input }) => {
                const project = await getPublicProject(context, input.projectId);

                const rows = await call(
                    environmentsRouter.listEnvironments,
                    { projectId: project.id },
                    { context: internalContext(context) },
                );

                return rows.map((row) => ({ ...row, projectId: project.id }));
            }),

        create: organizationProcedure
            .meta(scope("environments", "write"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/projects/{projectId}/environments",
                    summary: "Create an empty environment",
                    successStatus: 201,
                    tags: ["Environments"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT })
            .input(v.object({ projectId: id, name: environmentName, namespace: namespaceInput }))
            .output(environmentSchema)
            .handler(({ context, input }) => {
                assertWholeProjectAccess(context.access, input.projectId);

                return call(environmentsRouter.createEnvironment, input, {
                    context: internalContext(context),
                });
            }),

        get: organizationProcedure
            .meta(scope("environments", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/environments/{environmentId}",
                    summary: "Get an environment",
                    tags: ["Environments"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ environmentId: id }))
            .output(environmentSchema)
            .handler(({ context, input }) =>
                getPublicEnvironment(context, context.organizationId, input.environmentId),
            ),

        update: organizationProcedure
            .meta(scope("environments", "write"))
            .meta(
                openapi({
                    method: "PATCH",
                    path: "/environments/{environmentId}",
                    summary: "Rename an environment",
                    tags: ["Environments"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT })
            .input(v.object({ environmentId: id, name: environmentName }))
            .output(environmentSchema)
            .handler(async ({ context, input }) => {
                const { projectId } = await getPublicEnvironment(
                    context,
                    context.organizationId,
                    input.environmentId,
                );

                return call(
                    environmentsRouter.renameEnvironment,
                    { projectId, ...input },
                    { context: internalContext(context) },
                );
            }),

        // Like deleting a project: its resources leave the cluster, then the volumes they left
        // behind are deleted with their data. Production is refused.
        delete: organizationProcedure
            .meta(scope("environments", "write"))
            .meta(
                openapi({
                    method: "DELETE",
                    path: "/environments/{environmentId}",
                    summary: "Delete an environment",
                    description:
                        "Removes its resources from the cluster, then the volumes they left behind, with their data. Production can't be deleted; delete the project instead.",
                    tags: ["Environments"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, PRECONDITION_FAILED, BAD_GATEWAY })
            .input(v.object({ environmentId: id }))
            .output(v.object({ id }))
            .handler(async ({ context, input }) => {
                const { projectId } = await getPublicEnvironment(
                    context,
                    context.organizationId,
                    input.environmentId,
                );

                return call(
                    environmentsRouter.deleteEnvironment,
                    { projectId, ...input, deleteVolumes: true },
                    { context: internalContext(context) },
                );
            }),
    },

    resources: {
        list: organizationProcedure
            .meta(scope("resources", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/projects/{projectId}/resources",
                    summary: "List resources",
                    tags: ["Resources"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(
                v.object({
                    projectId: id,
                    /** Only this environment's resources; every environment's without it. */
                    environmentId: v.optional(id),
                }),
            )
            .output(v.array(resourceSchema))
            .handler(async ({ context, input }) => {
                const project = await getPublicProject(context, input.projectId);

                const rows = await context.db
                    .select()
                    .from(resources)
                    .where(
                        and(
                            eq(resources.projectId, project.id),
                            input.environmentId
                                ? eq(resources.environmentId, input.environmentId)
                                : allowedEnvironmentsCondition(
                                      context.access,
                                      project.id,
                                      resources.environmentId,
                                  ),
                            inArray(resources.type, [...resourceTypes]),
                        ),
                    )
                    .orderBy(asc(resources.createdAt));

                return publicResources(context.db, rows, context.access);
            }),

        create: organizationProcedure
            .meta(scope("resources", "write"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/projects/{projectId}/resources",
                    summary: "Create a resource",
                    successStatus: 201,
                    tags: ["Resources"],
                    description: `\`spec\` is a Compose file, or manifests on a Kubernetes cluster; \`git\` reads it from a repository instead. Nothing runs until a deployment is created. ${specNote}`,
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, BAD_GATEWAY, TIMEOUT, PAYLOAD_TOO_LARGE })
            .input(
                v.object({
                    projectId: id,
                    /** Production when left out. */
                    environmentId: v.optional(id),
                    name,
                    description,
                    spec: v.optional(gitText),
                    git: v.optional(gitSourceInput),
                    variables,
                }),
            )
            .output(resourceSchema)
            .handler(async ({ context, input }) => {
                assertEnvironmentAccess(
                    context.access,
                    input.projectId,
                    input.environmentId ?? input.projectId,
                );

                const project = await getPublicProject(context, input.projectId);
                const manifests = project.clusterKind === "kubernetes";

                // Checked before creating, so a refused request leaves nothing behind.
                assertNothingHidden(
                    context.access,
                    {
                        projectId: project.id,
                        environmentId: input.environmentId ?? project.id,
                    },
                    [input.spec, ...Object.values(input.variables ?? {})].join("\n"),
                );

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
                        environmentId: input.environmentId,
                        name: input.name,
                        description: input.description ?? undefined,
                        type: manifests ? "manifests" : "compose",
                        git: input.git,
                        ...(manifests ? { manifests: input.spec } : { compose: input.spec }),
                    },
                    { context: internalContext(context) },
                );

                if (env !== undefined)
                    await call(
                        resourcesRouter.updateVariables,
                        { projectId: project.id, resourceId: created!.id, env },
                        { context: internalContext(context) },
                    ).catch(async (error) => {
                        // A refused request leaves nothing behind.
                        await context.db.delete(resources).where(eq(resources.id, created!.id));

                        throw error;
                    });

                return getPublicResource(context, context.organizationId, created!.id);
            }),

        get: organizationProcedure
            .meta(scope("resources", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/resources/{resourceId}",
                    summary: "Get a resource",
                    tags: ["Resources"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ resourceId: id }))
            .output(resourceSchema)
            .handler(({ context, input }) =>
                getPublicResource(context, context.organizationId, input.resourceId),
            ),

        update: organizationProcedure
            .meta(scope("resources", "write"))
            .meta(
                openapi({
                    method: "PATCH",
                    path: "/resources/{resourceId}",
                    summary: "Update a resource",
                    tags: ["Resources"],
                    description: `Saves changes for the next deployment. Fields left out keep their value. Set \`icon\` to an HTTPS image URL, a base64 data URL such as \`data:image/png;base64,...\`, or \`null\` to clear it. \`git: null\` detaches the Git source, and \`variables\` replaces every Variable. Each part saves on its own, so a failed part leaves the ones before it saved. ${specNote}`,
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, BAD_GATEWAY, TIMEOUT, PAYLOAD_TOO_LARGE })
            .input(
                v.object({
                    resourceId: id,
                    name: v.optional(name),
                    description,
                    icon: v.nullish(v.pipe(v.string(), v.trim(), v.maxLength(1_000_000))),
                    spec: v.optional(gitText),
                    git: v.nullish(gitSourceInput),
                    variables,
                }),
            )
            .output(resourceSchema)
            .handler(async ({ context, input }) => {
                const { organizationId } = context;

                let resource = await ownedResource(
                    context,
                    organizationId,
                    input.resourceId,
                    resourceTypes,
                    "editable",
                );

                const manifests = resource.type === "manifests";

                // Providers send their whole configuration, so values equal to the saved ones
                // are no changes. Re-setting the same Git source would re-import it and reset its
                // draft and auto-deploy.
                const detailsChanged =
                    (input.name !== undefined && input.name !== resource.name) ||
                    (input.description !== undefined &&
                        (input.description || null) !== resource.description) ||
                    (input.icon !== undefined && (input.icon || null) !== resource.icon);

                const newGit =
                    input.git === null
                        ? resource.gitSource
                            ? null
                            : undefined
                        : input.git && sameGitSource(resource, input.git)
                          ? undefined
                          : input.git;

                // Sent back as it was shown, a spec with hidden values hasn't changed.
                const shown = resource.draftSpec && hideSpecValues(resource.draftSpec);

                const readable = canReadSecrets(context.access, resource);

                const spec =
                    !readable && input.spec === shown
                        ? (resource.draftSpec ?? undefined)
                        : input.spec;

                // Detaching keeps the spec saved, so a Compose `environment` moves into Variables, unless
                // its values are hidden.
                const newSpec =
                    spec === resource.draftSpec &&
                    (newGit !== null || (!readable && hidesValues(resource.draftSpec)))
                        ? undefined
                        : spec;

                // An app source's Compose file is Clowder's own, so it takes a spec.
                const fromGit =
                    newGit === undefined
                        ? Boolean(resource.gitSource && !resource.gitSource.app)
                        : Boolean(newGit);

                // API keys can't commit a draft to Git, so it could never be deployed.
                if (newSpec !== undefined && fromGit)
                    throw new ORPCError("BAD_REQUEST", {
                        message:
                            "This resource's spec comes from Git. Commit to its branch, or send git: null to detach it.",
                    });

                if (newSpec !== undefined) {
                    assertSpecVisible(context.access, resource);
                    assertNothingHidden(context.access, resource, newSpec);
                }

                // Checked before any part saves. Like updateComposeSpec, only a Compose spec without Git
                // moves its `environment` into the Variables that `variables` then replaces.
                if (newSpec !== undefined) validateSpec(newSpec, manifests);

                // As it will be saved: what moves depends on its comments too.
                const savedSpec =
                    newSpec &&
                    restoreComments(context.access, resource, newSpec, resource.draftSpec);

                const keepsGit = newGit === undefined && resource.gitSource;

                // `variables` replaces ones that can't be decrypted; any other edit of them fails.
                const repairing =
                    !manifests && input.variables !== undefined && hasUnreadableEnv(resource);

                const storedEnv =
                    repairing || newSpec === undefined
                        ? resourceEnvOrEmpty(resource)
                        : resourceEnv(resource);

                const baseEnv =
                    savedSpec !== undefined && !manifests && !keepsGit
                        ? moveComposeEnvironment(savedSpec, storedEnv).env
                        : storedEnv;

                const env =
                    input.variables &&
                    withVariables(
                        baseEnv,
                        restoreHiddenValues(context.access, resource, input.variables, storedEnv),
                    );

                const newEnv = env === baseEnv ? undefined : env;

                // Their details and Variables have no editor yet; see composeResourceTypes.
                if (manifests && (newEnv !== undefined || detailsChanged))
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Manifests resources only take spec and git changes.",
                    });

                const inner = internalContext(context);

                if (newGit === null)
                    resource = await call(
                        resourcesRouter.detachGitSource,
                        snapshot(context.access, resource),
                        {
                            context: inner,
                        },
                    );

                if (newGit)
                    resource = await call(
                        resourcesRouter.setGitSource,
                        { ...snapshot(context.access, resource), ...newGit },
                        { context: inner },
                    );

                // Before the spec, whose save reads them, but after Git, which can fail.
                if (repairing)
                    resource = await call(
                        resourcesRouter.updateVariables,
                        {
                            projectId: resource.projectId,
                            resourceId: resource.id,
                            env: env ?? "",
                        },
                        { context: inner },
                    );

                if (newSpec !== undefined)
                    resource = await call(
                        resourcesRouter.updateComposeSpec,
                        { ...snapshot(context.access, resource), spec: newSpec },
                        { context: inner },
                    );

                // Someone else changed them since they were read above.
                if (
                    newEnv !== undefined &&
                    !readable &&
                    !repairing &&
                    resourceEnv(resource) !== baseEnv
                )
                    throw new ORPCError("CONFLICT", {
                        message: "The resource's Variables changed. Send the request again.",
                    });

                if (newEnv !== undefined)
                    await call(
                        resourcesRouter.updateVariables,
                        {
                            projectId: resource.projectId,
                            resourceId: resource.id,
                            env: newEnv,
                            // Hidden values were restored from these, so they must still be stored.
                            expectedEnv:
                                readable || repairing ? undefined : shownEnv(baseEnv, resource),
                        },
                        { context: inner },
                    );

                if (detailsChanged)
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
                            icon:
                                (input.icon === undefined ? resource.icon : input.icon) ??
                                undefined,
                        },
                        { context: inner },
                    );

                return getPublicResource(context, organizationId, resource.id);
            }),

        // Removes the resource's services from its cluster, then the resource. Volumes stay.
        delete: organizationProcedure
            .meta(scope("resources", "write"))
            .meta(
                openapi({
                    method: "DELETE",
                    path: "/resources/{resourceId}",
                    summary: "Delete a resource",
                    tags: ["Resources"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, BAD_GATEWAY })
            .input(v.object({ resourceId: id }))
            .output(v.object({ id }))
            .handler(async ({ context, input }) => {
                // For an imported workload this removes the card only, as in the app.
                const resource = await ownedResource(
                    context,
                    context.organizationId,
                    input.resourceId,
                    resourceTypes,
                    "visible",
                );

                await call(
                    resourcesRouter.deleteResource,
                    { projectId: resource.projectId, resourceIds: [resource.id] },
                    { context: internalContext(context) },
                );

                return { id: resource.id };
            }),

        // Deploys the saved spec and Variables. Poll the deployment until it is ready or failed.
        deploy: organizationProcedure
            .meta(scope("resources", "deploy"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/resources/{resourceId}/deployments",
                    summary: "Deploy a resource",
                    successStatus: 201,
                    tags: ["Deployments"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, BAD_GATEWAY, TIMEOUT, PAYLOAD_TOO_LARGE })
            .input(v.object({ resourceId: id, recreate: v.optional(v.boolean(), false) }))
            .output(v.object({ id, status: deploymentStatus }))
            .handler(async ({ context, input }) => {
                const resource = await ownedResource(
                    context,
                    context.organizationId,
                    input.resourceId,
                    resourceTypes,
                    "editable",
                );

                return call(
                    resourcesRouter.deploy,
                    {
                        projectId: resource.projectId,
                        resourceId: resource.id,
                        recreate: input.recreate,
                        // API keys can't commit dashboard edits; ship them as overrides instead.
                        commit: false,
                    },
                    { context: internalContext(context) },
                );
            }),
    },

    deployments: {
        get: organizationProcedure
            .meta(scope("resources", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/deployments/{deploymentId}",
                    summary: "Get a deployment",
                    tags: ["Deployments"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ deploymentId: id }))
            .output(deploymentSchema)
            .handler(async ({ context: { access, db, organizationId }, input }) => {
                const [row] = await db
                    .select({
                        id: deployments.id,
                        resourceId: deployments.resourceId,
                        status: sql<DeploymentStatus>`${deployments.status}`,
                        progress: deployments.progress,
                        error: deployments.error,
                        createdAt: deployments.createdAt,
                        finishedAt: deployments.finishedAt,
                        projectId: resources.projectId,
                        environmentId: resources.environmentId,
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

                if (!row) throw new ORPCError("NOT_FOUND", { message: "Deployment not found." });

                assertEnvironmentAccess(access, row.projectId, row.environmentId);

                const { projectId: _projectId, environmentId: _environmentId, ...deployment } = row;

                // It may quote a value.
                return canReadSecrets(access, row)
                    ? deployment
                    : { ...deployment, error: deployment.error && HIDDEN_VALUE };
            }),
    },

    s3Connections: {
        list: organizationProcedure
            .meta(scope("s3_connections", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/s3-connections",
                    summary: "List S3 connections",
                    tags: ["S3 connections"],
                }),
            )
            .output(v.array(s3ConnectionSchema))
            .handler(({ context }) =>
                call(s3Router.list, undefined, { context: internalContext(context) }),
            ),

        // Secrets are write-only: no response ever includes them.
        create: organizationProcedure
            .meta(scope("s3_connections", "write"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/s3-connections",
                    summary: "Create an S3 connection",
                    successStatus: 201,
                    tags: ["S3 connections"],
                }),
            )
            .errors({ BAD_REQUEST, CONFLICT })
            .input(v.object({ name, connection: s3ConnectionInput }))
            .output(s3ConnectionSchema)
            .handler(({ context, input }) =>
                call(s3Router.create, input, { context: internalContext(context) }),
            ),

        get: organizationProcedure
            .meta(scope("s3_connections", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/s3-connections/{connectionId}",
                    summary: "Get an S3 connection",
                    tags: ["S3 connections"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ connectionId: id }))
            .output(s3ConnectionSchema)
            .handler(({ context, input }) => getS3Connection(context, input.connectionId)),

        // Leave the secrets out to keep the saved ones; changing the endpoint or account needs them.
        replace: organizationProcedure
            .meta(scope("s3_connections", "write"))
            .meta(
                openapi({
                    method: "PUT",
                    path: "/s3-connections/{connectionId}",
                    summary: "Replace an S3 connection",
                    tags: ["S3 connections"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT })
            .input(v.object({ connectionId: id, name, connection: s3ConnectionInput }))
            .output(s3ConnectionSchema)
            .handler(async ({ context, input }) => {
                const { version } = await getS3Connection(context, input.connectionId);

                return call(
                    s3Router.update,
                    { ...input, version },
                    { context: internalContext(context) },
                );
            }),

        // Refused while buckets provisioned from the connection remain.
        delete: organizationProcedure
            .meta(scope("s3_connections", "write"))
            .meta(
                openapi({
                    method: "DELETE",
                    path: "/s3-connections/{connectionId}",
                    summary: "Delete an S3 connection",
                    tags: ["S3 connections"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT })
            .input(v.object({ connectionId: id }))
            .output(v.object({ id }))
            .handler(async ({ context, input }) => {
                const { version } = await getS3Connection(context, input.connectionId);

                await call(
                    s3Router.remove,
                    { ...input, version },
                    { context: internalContext(context) },
                );

                return { id: input.connectionId };
            }),
    },

    buckets: {
        // Provisioning runs in the background: poll the bucket until it is ready or failed.
        create: organizationProcedure
            .meta(scope("buckets", "write"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/projects/{projectId}/buckets",
                    summary: "Create a bucket",
                    successStatus: 201,
                    tags: ["Buckets"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT })
            .input(
                v.object({
                    projectId: id,
                    /** Production when left out. */
                    environmentId: v.optional(id),
                    connectionId: id,
                    name,
                    bucket: s3ExistingBucketName,
                    /** False to import an existing bucket without creating or deleting it at the provider. */
                    managed: v.optional(v.boolean()),
                    description,
                }),
            )
            .output(bucketSchema)
            .handler(async ({ context, input }) => {
                assertEnvironmentAccess(
                    context.access,
                    input.projectId,
                    input.environmentId ?? input.projectId,
                );

                const { id: bucketId } = await call(
                    bucketsRouter.create,
                    { ...input, description: input.description ?? undefined },
                    { context: internalContext(context) },
                );

                return getPublicBucket(context, context.organizationId, bucketId);
            }),

        get: organizationProcedure
            .meta(scope("buckets", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/buckets/{bucketId}",
                    summary: "Get a bucket",
                    tags: ["Buckets"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ bucketId: id }))
            .output(bucketSchema)
            .handler(({ context, input }) =>
                getPublicBucket(context, context.organizationId, input.bucketId),
            ),

        // A null quota removes the limit. Needs a ready bucket.
        update: organizationProcedure
            .meta(scope("buckets", "write"))
            .meta(
                openapi({
                    method: "PATCH",
                    path: "/buckets/{bucketId}",
                    summary: "Update a bucket",
                    tags: ["Buckets"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, BAD_GATEWAY })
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
                    { context: internalContext(context) },
                );

                return { ...bucket, quota: input.quota };
            }),

        // Deletes the bucket at its provider in the background; it is gone once GET returns 404.
        delete: organizationProcedure
            .meta(scope("buckets", "write"))
            .meta(
                openapi({
                    method: "DELETE",
                    path: "/buckets/{bucketId}",
                    summary: "Delete a bucket",
                    tags: ["Buckets"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT })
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
                    { context: internalContext(context) },
                );

                return { id: bucket.id, status: "deleting" as const };
            }),

        credentials: organizationProcedure
            .meta(scope("buckets", "credentials"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/buckets/{bucketId}/credentials",
                    summary: "Get bucket credentials",
                    tags: ["Buckets"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ bucketId: id }))
            .output(v.object({ accessKey: v.string(), secretKey: v.string() }))
            .handler(async ({ context, input }) => {
                const bucket = await ownedResource(
                    context,
                    context.organizationId,
                    input.bucketId,
                    ["bucket"],
                    "visible",
                );

                return call(
                    bucketsRouter.credentials,
                    { projectId: bucket.projectId, resourceId: bucket.id },
                    { context: internalContext(context) },
                );
            }),
    },

    sandboxes: {
        list: organizationProcedure
            .meta(scope("sandboxes", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/projects/{projectId}/sandboxes",
                    summary: "List sandboxes",
                    tags: ["Sandboxes"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(
                v.object({
                    projectId: id,
                    /** Production when left out. */
                    environmentId: v.optional(id),
                }),
            )
            .output(v.array(sandboxSchema))
            .handler(async ({ context, input }) => {
                assertEnvironmentAccess(
                    context.access,
                    input.projectId,
                    input.environmentId ?? input.projectId,
                );

                await getPublicProject(context, input.projectId);

                const rows = await call(sandboxesRouter.list, input, {
                    context: internalContext(context),
                });

                return rows.map(formatPublicSandbox);
            }),

        // Provisioning runs in the background unless `waitSeconds` is set.
        create: organizationProcedure
            .meta(scope("sandboxes", "write"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/projects/{projectId}/sandboxes",
                    summary: "Create a sandbox",
                    successStatus: 201,
                    tags: ["Sandboxes"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, PRECONDITION_FAILED, BAD_GATEWAY })
            .input(
                v.pipe(
                    v.object({
                        projectId: id,
                        /** Production when left out. */
                        environmentId: v.optional(id),
                        /** Auto-generated when left out. */
                        slug: v.optional(sandboxSlug),
                        /** Defaults to the project's cluster when left out. */
                        clusterId: v.optional(id),
                        machine: v.optional(
                            v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(63)),
                        ),
                        /** Organization sandbox image ID, or `"debian"`. */
                        imageId: v.optional(v.union([v.literal(BUILT_IN_IMAGE.id), id])),
                        /** Public OCI image reference (overrides `imageId`). */
                        image: v.optional(sandboxImageReference),
                        /** Existing unused volume ID to reuse for `/root`. */
                        volumeId: v.optional(id),
                        /** OpenSSH public keys, one per line. Required unless `password` is set. */
                        authorizedKeys: v.optional(v.pipe(v.string(), v.maxLength(16_384))),
                        /** Root SSH password (at least 8 characters). Required unless `authorizedKeys` is set. */
                        password: v.optional(
                            v.pipe(v.string(), v.minLength(8), v.maxLength(256), sensitiveString),
                        ),
                        runtime: v.optional(runtimeName),
                        /** Custom environment variables injected into the sandbox container. */
                        env: v.optional(v.pipe(sandboxEnv, sensitive)),
                        /** CPU limit in cores, e.g. `0.5` or `2`. */
                        cpus: v.optional(sandboxCpus),
                        /** Memory limit in Compose format, e.g. `"512m"` or `"2g"`. */
                        memory: v.optional(sandboxMemory),
                        /** When true, destroying the sandbox also deletes its volume. */
                        ephemeral: v.optional(v.boolean()),
                        /** Automatically destroy the sandbox after this many seconds (60 to 2592000). */
                        ttlSeconds: v.optional(sandboxTtlSeconds),
                        /** Poll up to this many seconds (1–120) until provisioning finishes. */
                        waitSeconds: v.optional(
                            v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(120)),
                        ),
                    }),
                    v.check(
                        (input) => Boolean(input.authorizedKeys || input.password),
                        "Add an SSH public key or a password.",
                    ),
                ),
            )
            .output(sandboxSchema)
            .handler(async ({ context, input, signal }) => {
                assertEnvironmentAccess(
                    context.access,
                    input.projectId,
                    input.environmentId ?? input.projectId,
                );

                const { waitSeconds, ...createInput } = input;

                const { id: sandboxId } = await call(sandboxesRouter.create, createInput, {
                    context: internalContext(context),
                });

                let sandbox = await getPublicSandbox(context, context.organizationId, sandboxId);

                if (waitSeconds && sandbox.status === "provisioning") {
                    const deadline = Date.now() + waitSeconds * 1000;

                    while (
                        sandbox.status === "provisioning" &&
                        Date.now() < deadline &&
                        !signal?.aborted
                    ) {
                        await delay(500, undefined, { signal }).catch(() => {});

                        if (signal?.aborted) break;

                        sandbox = await getPublicSandbox(
                            context,
                            context.organizationId,
                            sandboxId,
                        );
                    }
                }

                return sandbox;
            }),

        get: organizationProcedure
            .meta(scope("sandboxes", "read"))
            .meta(
                openapi({
                    method: "GET",
                    path: "/sandboxes/{sandboxId}",
                    summary: "Get a sandbox",
                    tags: ["Sandboxes"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND })
            .input(v.object({ sandboxId: id }))
            .output(sandboxSchema)
            .handler(({ context, input }) =>
                getPublicSandbox(context, context.organizationId, input.sandboxId),
            ),

        // Destroys the sandbox in the background; it is gone once GET returns 404.
        delete: organizationProcedure
            .meta(scope("sandboxes", "write"))
            .meta(
                openapi({
                    method: "DELETE",
                    path: "/sandboxes/{sandboxId}",
                    inputStructure: "detailed",
                    summary: "Destroy a sandbox",
                    tags: ["Sandboxes"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT })
            .input(
                v.object({
                    params: v.object({ sandboxId: id }),
                    query: v.object({
                        /** Also delete the sandbox's volume instead of keeping it for reuse. */
                        deleteVolume: v.optional(
                            v.union([v.boolean(), v.picklist(["true", "false"])]),
                        ),
                    }),
                }),
            )
            .output(v.object({ id, status: v.literal("destroying") }))
            .handler(async ({ context, input }) => {
                const sandbox = await getPublicSandbox(
                    context,
                    context.organizationId,
                    input.params.sandboxId,
                );

                await call(
                    sandboxesRouter.destroy,
                    {
                        projectId: sandbox.projectId,
                        resourceId: sandbox.id,
                        deleteVolume:
                            input.query.deleteVolume === undefined
                                ? undefined
                                : String(input.query.deleteVolume) === "true",
                    },
                    { context: internalContext(context) },
                );

                return { id: sandbox.id, status: "destroying" as const };
            }),

        exec: organizationProcedure
            .meta(scope("sandboxes", "exec"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/sandboxes/{sandboxId}/exec",
                    summary: "Run a command in a sandbox",
                    tags: ["Sandboxes"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, PRECONDITION_FAILED, BAD_GATEWAY })
            .input(
                v.object({
                    sandboxId: id,
                    /** Executable and arguments, e.g. `["sh", "-c", "ls -la"]`. */
                    command: v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(256)),
                    stdin: v.optional(v.pipe(v.string(), v.maxLength(1_048_576))),
                    cwd: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(4096))),
                    env: v.optional(v.pipe(sandboxEnv, sensitive)),
                    timeoutSeconds: v.optional(
                        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(300)),
                    ),
                }),
            )
            .output(sandboxExecResultSchema)
            .handler(async ({ context, input }) => {
                const { sandboxId, ...execInput } = input;

                const sandbox = await getPublicSandbox(context, context.organizationId, sandboxId);

                return call(
                    sandboxesRouter.exec,
                    { projectId: sandbox.projectId, resourceId: sandbox.id, ...execInput },
                    { context: internalContext(context) },
                );
            }),

        start: organizationProcedure
            .meta(scope("sandboxes", "write"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/sandboxes/{sandboxId}/start",
                    summary: "Start a stopped sandbox",
                    tags: ["Sandboxes"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, PRECONDITION_FAILED, BAD_GATEWAY })
            .input(v.object({ sandboxId: id }))
            .output(sandboxSchema)
            .handler(async ({ context, input }) => {
                const sandbox = await getPublicSandbox(
                    context,
                    context.organizationId,
                    input.sandboxId,
                );

                await call(
                    sandboxesRouter.setRunning,
                    { projectId: sandbox.projectId, resourceId: sandbox.id, running: true },
                    { context: internalContext(context) },
                );

                return getPublicSandbox(context, context.organizationId, sandbox.id);
            }),

        stop: organizationProcedure
            .meta(scope("sandboxes", "write"))
            .meta(
                openapi({
                    method: "POST",
                    path: "/sandboxes/{sandboxId}/stop",
                    summary: "Stop a running sandbox",
                    tags: ["Sandboxes"],
                }),
            )
            .errors({ BAD_REQUEST, NOT_FOUND, CONFLICT, PRECONDITION_FAILED, BAD_GATEWAY })
            .input(v.object({ sandboxId: id }))
            .output(sandboxSchema)
            .handler(async ({ context, input }) => {
                const sandbox = await getPublicSandbox(
                    context,
                    context.organizationId,
                    input.sandboxId,
                );

                await call(
                    sandboxesRouter.setRunning,
                    { projectId: sandbox.projectId, resourceId: sandbox.id, running: false },
                    { context: internalContext(context) },
                );

                return getPublicSandbox(context, context.organizationId, sandbox.id);
            }),
    },
};
