import { sql } from "drizzle-orm";
import * as t from "drizzle-orm/pg-core";
import type { AuditAction, AuditTargetType } from "../audit-actions";
import { deployedVariables, encryptedText, resourceSettings } from "../secret-column";
import { resourceSlug } from "../slug";
import type { MemberPermissions } from "../api-key-scopes";
import { apikey, member, organization, user } from "./auth";

export type MonitoringStorage = { type: "volume" | "bind"; source: string };

export const instanceSettings = t.pgTable(
    "instance_settings",
    {
        id: t.integer("id").primaryKey().default(1),
        signupsEnabled: t.boolean("signups_enabled").notNull().default(false),
    },
    (table) => [t.check("instance_settings_singleton", sql`${table.id} = 1`)],
);

// Nothing reads this since the list view was removed; kept so no migration drops user data.
export const userSettings = t.pgTable("user_settings", {
    userId: t
        .text("user_id")
        .primaryKey()
        .references(() => user.id, { onDelete: "cascade" }),
    canvasMode: t.boolean("canvas_mode").notNull().default(true),
});

/**
 * A cluster Clowder is setting up on a server over SSH. `initState` tracks how far `uc machine init`
 * got: "partial" means a cluster exists on the server but its setup failed, and "reset" that the
 * user approved resetting it on the next attempt.
 */
export type ClusterProvisioning = {
    host: string;
    port: number;
    user: string;
    /** Authorized on the server by the user; the private half is in `provisioningSecrets`. */
    publicKey: string;
    initState: "none" | "partial" | "reset" | "done";
    /** Caddy shares certificates through Uncloud's cluster store once the cluster is ready. */
    caddyStorage: boolean;
};

/** A server an admin is adding to a ready cluster over SSH, one at a time. */
export type PendingMachine = {
    host: string;
    port: number;
    user: string;
    /** The Uncloud machine name; null lets Uncloud name it after its hostname. */
    name: string | null;
    /** Authorized on the server by the admin; the private half is in `pendingMachineKey`. */
    publicKey: string;
    /** ISO time it was prepared; only `AddMachine` attempts since then are its own. */
    preparedAt: string;
    /** Set once an attempt runs uc on it, so a retry knows a member it finds was added by Clowder. */
    joining?: boolean;
    /** Set once it is a member, so a retry only finishes spreading the cluster's services to it. */
    joined: { id: string; name: string } | null;
};

export type ClusterInitializationConfiguration = {
    /** Uncloud machine name. Legacy rows may still hold an ID; Uncloud accepts either. */
    machine: string;
    retentionDays: number;
    /** Seconds between scrapes; absent on clusters set up before it was configurable (30s). */
    scrapeIntervalSeconds?: number;
    /** Which metrics are kept, "all" or "charted"; absent keeps all. */
    storedMetrics?: string;
    /** Fixed managed volumes; omitted in new requests and defaulted server-side. */
    greptimeStorage?: MonitoringStorage;
    alloyStorage?: MonitoringStorage;
};

/** What runs the cluster, and so how Clowder deploys to it. */
export type ClusterKind = "uncloud" | "kubernetes";

/** The Kubernetes distributions Clowder tells apart; anything else is plain `kubernetes`. */
export type KubernetesDistribution = "k3s" | "rke2" | "gke" | "eks" | "kubernetes";

/** Optional features a Kubernetes cluster may support, each gated on its own check. */
export type KubernetesCapability =
    | "exec"
    | "volumes"
    | "gateways"
    | "ingress"
    | "observability"
    | "workloads";

export type ClusterHealthProblem = "degraded" | "unreachable";

export type ClusterHealth = {
    /** Null once it recovered. */
    problem: ClusterHealthProblem | null;
    issues: string[];
    /** When the organization was last notified about it, in ISO 8601. */
    at: string;
    /**
     * Everything that goes on, with when it started, in ISO 8601: each issue, and null for being
     * unreachable. Issues stay while it's unreachable, as nothing tells whether they're over.
     * Missing on one from before it was kept.
     */
    open?: { issue: string | null; since: string }[];
};

/** What the worker's checks saw of the cluster's containers restarting. */
export type CrashLoops = {
    /** By container: its restart count, and the recent checks that saw it rise. */
    restarts: Record<string, { count: number; seen: string[] }>;
    /** By service: the ones that keep restarting, since when, and since when it's calm or gone, if it is. */
    looping: Record<
        string,
        { resourceId: string; since: string; calmSince: string | null; goneSince: string | null }
    >;
    /** By resource: when what channels were told about it last changed. A message from before is outdated. */
    changed: Record<string, string>;
};

export const clusters = t.pgTable(
    "clusters",
    {
        id: t.uuid("id").primaryKey(),
        name: t.text("name").notNull(),
        kind: t.text("kind").$type<ClusterKind>().notNull().default("uncloud"),
        // Null on Kubernetes clusters, which have no sidecar; their credentials are in `kubernetes_clusters`.
        sidecarUrl: t.text("sidecar_url"),
        sidecarToken: encryptedText("sidecar_token", "sidecar-token"),
        // The self-signed certificate Clowder pinned for a cluster it created; null trusts public CAs.
        sidecarCertificate: t.text("sidecar_certificate"),
        // Set while Clowder creates the cluster on a server over SSH, and cleared once it's ready.
        provisioning: t.jsonb("provisioning").$type<ClusterProvisioning>(),
        // JSON of the single-use SSH private key and the sidecar's TLS key, deleted with `provisioning`.
        provisioningSecrets: encryptedText("provisioning_secrets", "cluster-provisioning"),
        // A server being added to the cluster over SSH, cleared once it has joined.
        pendingMachine: t.jsonb("pending_machine").$type<PendingMachine>(),
        // The single-use SSH private key for `pendingMachine`, deleted with it.
        pendingMachineKey: encryptedText("pending_machine_key", "cluster-pending-machine"),
        greptimeUrl: t.text("greptime_url"),
        // What the worker's checks last confirmed; null until they find a problem.
        health: t.jsonb("health").$type<ClusterHealth>(),
        // Null until a container restarts. It names services of any project, so no API returns it as is.
        crashLoops: t.jsonb("crash_loops").$type<CrashLoops>(),
        // The `caddy` service as a resource in the cluster's internal project; adopted on first view.
        caddyResourceId: t
            .uuid("caddy_resource_id")
            .references((): t.AnyPgColumn => resources.id, { onDelete: "set null" }),
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        initializedAt: t.timestamp("initialised_at", { withTimezone: true }),
        initializationRequestedAt: t.timestamp("initialization_requested_at", {
            withTimezone: true,
        }),
        initializationStatus: t.text("initialization_status").notNull().default("uninitialized"),
        initializationError: t.text("initialization_error"),
        initializationConfiguration: t
            .jsonb("initialization_configuration")
            .$type<ClusterInitializationConfiguration>(),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t.index("clusters_organization_idx").on(table.organizationId),
        t.index("clusters_caddy_resource_idx").on(table.caddyResourceId),
    ],
);

// How Clowder reaches a Kubernetes cluster's API server. Never return this table through the API.
export const kubernetesClusters = t.pgTable("kubernetes_clusters", {
    clusterId: t
        .uuid("cluster_id")
        .primaryKey()
        .references(() => clusters.id, { onDelete: "cascade" }),
    server: t.text("server").notNull(),
    // PEM CA bundle for the API server; null trusts public CAs.
    certificate: t.text("certificate"),
    token: encryptedText("token", "kubernetes-token", "clowder").notNull(),
    // k3s, gke, ... as `/version` reported it on the last check; null until the first one.
    distribution: t.text("distribution").$type<KubernetesDistribution>(),
    // Which optional features the last check found; null until the first one.
    capabilities: t.jsonb("capabilities").$type<Record<KubernetesCapability, boolean>>(),
    // Required permissions the token lacked on the last check, e.g. `patch apps/deployments`, so
    // the cluster lists show it degraded without the check's access reviews; null until the first.
    missingAccess: t.text("missing_access").array(),
    // The components YAML's Greptime password, encrypted like `cluster_monitoring`'s; null until it's first shown.
    monitoringPassword: t.text("monitoring_password"),
    // The Gateway new HTTPRoutes attach to unless the user picks another, as `namespace/name`.
    defaultGateway: t.text("default_gateway"),
    // The only namespaces the token reaches, through RoleBindings; null when it reaches them all.
    namespaces: t.text("namespaces").array(),
});

// Card and frame positions on the project canvas, keyed by node id.
export type CanvasLayout = Record<string, { x: number; y: number }>;

export const projects = t.pgTable(
    "projects",
    {
        id: t.uuid("id").primaryKey(),
        name: t.text("name").notNull(),
        description: t.text("description"),
        clusterId: t
            .uuid("cluster_id")
            .notNull()
            .references(() => clusters.id, { onDelete: "cascade" }),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        isInternal: t.boolean("is_internal").default(false),
        canvasLayout: t.jsonb("canvas_layout").$type<CanvasLayout>(),
        // The environment every pull request gets a fork of; null when previews are off.
        previewEnvironmentId: t
            .uuid("preview_environment_id")
            .references((): t.AnyPgColumn => environments.id, { onDelete: "set null" }),
        // Pull requests without activity since then get no preview, so turning previews on
        // doesn't deploy every one that already has the label.
        previewsEnabledAt: t.timestamp("previews_enabled_at", { withTimezone: true }),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t.index("projects_cluster_idx").on(table.clusterId),
        t.index("projects_preview_environment_idx").on(table.previewEnvironmentId),
    ],
);

/** The pull request a preview environment deploys. */
export type EnvironmentPullRequest = {
    connectionId: string;
    repositoryUrl: string;
    number: string;
    /** The last comment Clowder posted on it, so an unchanged one isn't sent again. */
    comment?: string;
};

// A project's resources are split into environments. The default one (`production`) has its
// project's id, so its Kubernetes namespace stays `clowder-<project id>`. A trigger on `projects`
// (migration `environments`) inserts it with every project.
export const environments = t.pgTable(
    "environments",
    {
        id: t.uuid("id").primaryKey(),
        projectId: t
            .uuid("project_id")
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        name: t.text("name").notNull(),
        // The environment it was forked from, which Sync pulls from; null once that is deleted.
        parentId: t.uuid("parent_id").references((): t.AnyPgColumn => environments.id, {
            onDelete: "set null",
        }),
        // Set on a preview, which is deleted once its pull request closes.
        pullRequest: t.jsonb("pull_request").$type<EnvironmentPullRequest>(),
        // The Kubernetes namespace its creator picked; null for the generated one. Never changes:
        // what is deployed would stay behind in the old one.
        namespace: t.text("namespace"),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
    },
    (table) => [
        t.unique("environments_project_name_uidx").on(table.projectId, table.name),
        t.index("environments_parent_idx").on(table.parentId),
        t.index("environments_namespace_idx").on(table.namespace),
    ],
);

// Railway's starred projects, per user.
export const projectFavorites = t.pgTable(
    "project_favorites",
    {
        userId: t
            .text("user_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
        projectId: t
            .uuid("project_id")
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
    },
    (table) => [
        t.primaryKey({ columns: [table.userId, table.projectId] }),
        t.index("project_favorites_project_idx").on(table.projectId),
    ],
);

export type GitProvider =
    | "forgejo"
    | "github"
    | "gitlab"
    | "gitea"
    | "bitbucket"
    | "gitee"
    | "gitcafe"
    | "pushin"
    | "upstream"
    | "generic";

export type GitAccount = { id: string; login: string; name: string | null };

export type GitKnownRepository = { url: string; name: string; defaultBranch: string };

export const gitOAuthProviders = t.pgTable(
    "git_oauth_providers",
    {
        id: t.text("id").primaryKey(),
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        name: t.text("name").notNull(),
        provider: t.text("provider").$type<"forgejo" | "github" | "gitea">().notNull(),
        serverUrl: t.text("server_url").notNull(),
        clientId: t.text("client_id").notNull(),
        encryptedClientSecret: t.text("encrypted_client_secret").notNull(),
        active: t.boolean("active").notNull().default(true),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
    },
    (table) => [t.index("git_oauth_providers_organization_idx").on(table.organizationId)],
);

export const gitConnections = t.pgTable(
    "git_connections",
    {
        id: t.uuid("id").primaryKey(),
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        name: t.text("name").notNull(),
        provider: t.text("provider").$type<GitProvider>().notNull(),
        serverUrl: t.text("server_url").notNull(),
        authType: t.text("auth_type").$type<"token" | "oauth">().notNull().default("token"),
        account: t.jsonb("account").$type<GitAccount>(),
        repositories: t.jsonb("repositories").$type<GitKnownRepository[]>().notNull().default([]),
        encryptedCredentials: t.text("encrypted_credentials"),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [t.index("git_connections_organization_idx").on(table.organizationId)],
);

export type ResourceGitSource = {
    repositoryUrl: string;
    branch: string;
    // The Compose file, or for an app source the Dockerfile or directory it builds.
    path: string;
    // The repository is the app: Clowder keeps its Compose file, so pulls never replace the draft
    // and `blob` is empty. Unset on Compose sources.
    app?: boolean;
    revision: string;
    // The commit message of `revision`.
    message: string;
    // Object ids at `revision`: the Compose file's blob and the watched directory's tree.
    // A draft whose blob id differs from `blob` has changes that are not in Git yet.
    blob: string;
    tree: string;
    // Redeploy when a push changes the tree at `watchPath` ("." is the repository root).
    autoDeploy: boolean;
    watchPath: string;
};

// Canvas frames around a project's resources. Layout only: deploys never read it.
export const resourceGroups = t.pgTable(
    "resource_groups",
    {
        id: t.uuid("id").primaryKey(),
        projectId: t
            .uuid("project_id")
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        environmentId: t
            .uuid("environment_id")
            .notNull()
            .references(() => environments.id, { onDelete: "cascade" }),
        name: t.text("name").notNull(),
        icon: t.text("icon"),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
    },
    (table) => [
        t.index("resource_groups_project_idx").on(table.projectId),
        t.index("resource_groups_environment_idx").on(table.environmentId),
    ],
);

export const resources = t.pgTable(
    "resources",
    {
        id: t.uuid("id").primaryKey(),
        name: t.text("name").notNull(),
        // Permanent prefix of its service and volume names; see `resourceSlug`.
        slug: t
            .text("slug")
            .notNull()
            .$defaultFn(() => resourceSlug()),
        description: t.text("description"),
        icon: t.text("icon"),
        type: t.text("type").default("compose"),
        // Last successfully deployed source; edits are saved separately.
        spec: t.text("spec"),
        draftSpec: t.text("draft_spec"),
        // Staged Git config files (`configs.*.file`, as written in Compose); the next deploy
        // ships them whether or not they are already committed to the branch.
        draftConfigFiles: t.jsonb("draft_config_files").$type<Record<string, string>>(),
        // Services the next deploy pulls `from` again for, since its tag names a newer image.
        // `stagedPulls` leaves out those the draft changed since.
        draftPulls: t.jsonb("draft_pulls").$type<{ service: string; from: string }[]>(),
        // Staged for deletion: removed when the staged changes are applied, cleared by discard.
        pendingDelete: t.boolean("pending_delete").notNull().default(false),
        // A workload Clowder didn't deploy, shown read-only: `spec` is a snapshot of it, and Clowder
        // never applies, changes or deletes it in the cluster. Removing it removes only the row.
        imported: t.boolean("imported").notNull().default(false),
        // `env` holds the Variables, encrypted at rest.
        settings: resourceSettings("settings"),
        // How often `draft_spec` and the Variables in `settings` changed, counted by a trigger. They
        // tell versions apart for someone the values in them are hidden from.
        draftRevision: t.integer("draft_revision").notNull().default(0),
        envRevision: t.integer("env_revision").notNull().default(0),
        // Migration makes this FK deferred so organization-wide cascades can finish.
        gitConnectionId: t
            .uuid("git_connection_id")
            .references(() => gitConnections.id, { onDelete: "no action" }),
        gitSource: t.jsonb("git_source").$type<ResourceGitSource>(),
        projectId: t
            .uuid("project_id")
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        // Always an environment of the same project.
        environmentId: t
            .uuid("environment_id")
            .notNull()
            .references(() => environments.id, { onDelete: "cascade" }),
        // The resource it was forked from in the parent environment, which Sync updates it from.
        // No foreign key: once that one is deleted, Sync stages this one's deletion.
        forkedFromId: t.uuid("forked_from_id"),
        // Always a group of the same project; the API checks it on every write.
        groupId: t.uuid("group_id").references(() => resourceGroups.id, { onDelete: "set null" }),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t.index("resources_project_idx").on(table.projectId),
        t.index("resources_environment_idx").on(table.environmentId),
        t.index("resources_group_idx").on(table.groupId),
        t.index("resources_git_connection_idx").on(table.gitConnectionId),
        t.uniqueIndex("resources_slug_idx").on(table.slug),
        // Text added before or after encrypted Variables makes them unreadable. A version from before they were
        // encrypted would do that while it's being replaced, so its save fails instead.
        t.check(
            "resources_variables_intact",
            sql`${table.settings}->>'env' !~ '(?n)^enc:v1:' or ${table.settings}->>'env' ~ '^enc:v1:[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]*$'`,
        ),
    ],
);

// A BuildKit service that builds images, deployed as a resource in the cluster's internal project.
// A resource picks one with `settings.builderId`; see `resourceBuilder` for what it gets otherwise.
export const builders = t.pgTable(
    "builders",
    {
        resourceId: t
            .uuid("resource_id")
            .primaryKey()
            .references(() => resources.id, { onDelete: "cascade" }),
        clusterId: t
            .uuid("cluster_id")
            .notNull()
            .references(() => clusters.id, { onDelete: "cascade" }),
        machine: t.text("machine").notNull(),
        // A Docker alternative runtime, such as runsc or kata. Null uses Docker's default.
        runtime: t.text("runtime"),
        // How much build cache to keep.
        cacheGb: t.integer("cache_gb").notNull().default(10),
        isDefault: t.boolean("is_default").notNull().default(false),
    },
    (table) => [
        t.index("builders_cluster_idx").on(table.clusterId),
        t
            .uniqueIndex("builders_default_idx")
            .on(table.clusterId)
            .where(sql`${table.isDefault}`),
    ],
);

// Private provisioning state. Never return this table through resource/project APIs.
export const clusterMonitoring = t.pgTable("cluster_monitoring", {
    clusterId: t
        .uuid("cluster_id")
        .primaryKey()
        .references(() => clusters.id, { onDelete: "cascade" }),
    projectId: t
        .uuid("project_id")
        .notNull()
        .unique()
        .references(() => projects.id, { onDelete: "cascade" }),
    resourceId: t
        .uuid("resource_id")
        .notNull()
        .unique()
        .references(() => resources.id, { onDelete: "cascade" }),
    encryptedPassword: t.text("encrypted_password").notNull(),
    // MONITORING_VERSION of the last successful deploy; null predates versioning.
    templateVersion: t.integer("template_version"),
    // A Compose file someone edited, deployed instead of the bundled template until it's reset.
    customTemplate: t.text("custom_template"),
});

// "pending" waits for the user to authorize the public key on the server.

export type DeploymentStatus = "queued" | "running" | "ready" | "failed" | "cancelled";

// Where a resource deployment came from. "docker" is a Compose edited in Clowder, without Git;
// "manifests" the same for Kubernetes manifests.
export type DeploymentMetadata = {
    source: Exclude<GitProvider, "generic"> | "git" | "docker" | "manifests";
    trigger: "manual" | "webhook" | "poll";
    /** Where the resource was; its Variables stay behind when it moves. Missing on older deployments. */
    environmentId?: string;
    commit?: { sha: string; message: string };
    /** Where a deployment that builds images checks out its commit, as the resource had it when queued. */
    git?: {
        /** Null for a public repository, read without credentials. */
        connectionId: string | null;
        repositoryUrl: string;
        branch: string;
        path: string;
        /** An app source's own path; `path` is the same for all of them. Missing on older deployments. */
        app?: string;
        revision: string;
    };
    /** On a rollback: the commit its resource's Git source was on before. */
    replacedCommit?: Pick<ResourceGitSource, "revision" | "message" | "blob" | "tree">;
    /** Each service's image with Variables and references resolved, saved by the worker. */
    images?: Record<string, string>;
    /** The services whose image it pulls again, since their tag names a newer one. */
    pull?: string[];
    /** Where its `x-ports` are served over HTTP, saved by the worker. */
    urls?: string[];
    /** Config files shipped as overrides instead of Git versions, by `configs.*.file`. */
    configOverrides?: string[];
};

export const deployments = t.pgTable(
    "deployments",
    {
        id: t.uuid("id").primaryKey(),
        clusterId: t
            .uuid("cluster_id")
            .notNull()
            .references(() => clusters.id, { onDelete: "cascade" }),
        name: t.text("name").notNull(),
        resourceId: t.uuid("resource_id").references(() => resources.id, { onDelete: "cascade" }),
        status: t.text("status").notNull().default("queued"),
        // Deterministic effect-mq job id (`${clusterId}:${requestId}`), used by
        // the worker to attach progress to the right deployment.
        jobId: t.text("job_id").notNull().unique(),
        // Compose spec captured at deploy time. Null for cluster initialization.
        spec: t.text("spec"),
        // The images this deployment built and the builder it used, as Compose. Null when it built none.
        buildSpec: t.text("build_spec"),
        // Null for cluster initialization.
        metadata: t.jsonb("metadata").$type<DeploymentMetadata>(),
        configuration: t.jsonb("configuration").$type<ClusterInitializationConfiguration>(),
        error: t.text("error"),
        progress: t.smallint("progress").notNull().default(0),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
        finishedAt: t.timestamp("finished_at", { withTimezone: true }),
    },
    (table) => [
        t.index("deployments_cluster_idx").on(table.clusterId, table.createdAt.desc()),
        // Latest deployment per resource (status badges, history, removal checks).
        t.index("deployments_resource_idx").on(table.resourceId, table.createdAt.desc()),
        t
            .index("deployments_resource_ready_idx")
            .on(table.resourceId, table.finishedAt.desc().nullsLast(), table.createdAt.desc())
            .where(sql`${table.name} = 'DeployResource' AND ${table.status} = 'ready'`),
        t
            .index("deployments_resource_attempted_idx")
            .on(table.resourceId, table.createdAt.desc())
            .where(sql`${table.name} = 'DeployResource' AND ${table.status} <> 'cancelled'`),
        t.index("deployments_status_created_at_idx").on(table.status, table.createdAt.desc()),
        // The outbox sweep reads queued rows every few seconds.
        t
            .index("deployments_queued_idx")
            .on(table.name)
            .where(sql`${table.status} = 'queued'`),
    ],
);

export const deploymentLogs = t.pgTable(
    "deployment_logs",
    {
        id: t.bigserial("id", { mode: "number" }).primaryKey(),
        deploymentId: t
            .uuid("deployment_id")
            .notNull()
            .references(() => deployments.id, { onDelete: "cascade" }),
        stream: t.text("stream").notNull().default("build"),
        text: t.text("text").notNull(),
        metadata: t
            .jsonb("metadata")
            .$type<{ level?: "info" | "debug" | "error"; event?: string }>()
            .notNull()
            .default({}),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
    },
    (table) => [t.index("deployment_logs_deployment_idx").on(table.deploymentId, table.id)],
);

// Private deploy inputs (naming prefix, env, recreate). The Compose spec lives on
// deployments.spec so every deployment row carries what it deployed.
export const resourceDeploymentInputs = t.pgTable("resource_deployment_inputs", {
    deploymentId: t
        .uuid("deployment_id")
        .primaryKey()
        .references(() => deployments.id, { onDelete: "cascade" }),
    prefix: t.text("prefix").notNull(),
    // The Variables this deployment shipped, encrypted like `resources.settings.env`. The column was
    // renamed from `env` so a worker from before that fails, instead of deploying them as empty.
    env: deployedVariables("encrypted_env").notNull().default(""),
    recreate: t.boolean("recreate").notNull().default(false),
    // Contents of relative `configs.*.file` paths read from Git, keyed as written in the Compose file.
    configFiles: t.jsonb("config_files").$type<Record<string, string>>().notNull().default({}),
});

// Mirrors `S3ProviderId` in @clowder/s3; the check constraint below keeps the database honest.
export type S3Provider = "generic" | "rustfs" | "r2" | "hippius";

// Account-level provider access; buckets are provisioned as project resources.
export const s3Connections = t.pgTable(
    "s3_connections",
    {
        id: t.uuid("id").primaryKey(),
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        name: t.text("name").notNull(),
        provider: t.text("provider").$type<S3Provider>().notNull(),
        // R2 derives its endpoint from the account ID.
        endpoint: t.text("endpoint").notNull(),
        region: t.text("region").notNull().default("us-east-1"),
        forcePathStyle: t.boolean("force_path_style").notNull().default(false),
        // Encrypted S3 access-key/secret-key pair. R2 derives it from the API token.
        encryptedCredentials: t.text("encrypted_credentials").notNull(),
        // Provider's account identifier; R2 uses the Cloudflare account ID.
        providerAccountId: t.text("provider_account_id"),
        // Provider management API token, used to mint per-bucket tokens.
        encryptedApiToken: t.text("encrypted_api_token"),
        // Optional existing bucket for bucket-scoped Generic S3 keys.
        bucket: t.text("bucket"),
        lastTestedAt: t.timestamp("last_tested_at", { withTimezone: true }),
        lastTestStatus: t.text("last_test_status").$type<"success" | "failure">(),
        lastTestError: t.text("last_test_error"),
        version: t.integer("version").notNull().default(1),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t.index("s3_connections_organization_idx").on(table.organizationId),
        t.unique("s3_connections_organization_name_uidx").on(table.organizationId, table.name),
        t.check(
            "s3_connections_provider_check",
            sql`${table.provider} in ('generic', 'rustfs', 'r2', 'hippius')`,
        ),
        t.check(
            "s3_connections_provider_account_check",
            sql`(${table.provider} = 'r2') = (
                ${table.providerAccountId} is not null and ${table.encryptedApiToken} is not null
            )`,
        ),
        t.check(
            "s3_connections_hippius_token_check",
            sql`${table.provider} != 'hippius' or (
                ${table.providerAccountId} is null and ${table.encryptedApiToken} is not null
            )`,
        ),
        t.check(
            "s3_connections_test_status_check",
            sql`${table.lastTestStatus} in ('success', 'failure') or ${table.lastTestStatus} is null`,
        ),
        t.check(
            "s3_connections_bucket_check",
            sql`${table.bucket} is null or ${table.provider} = 'generic'`,
        ),
    ],
);

export type S3BucketStatus = "provisioning" | "ready" | "failed" | "deleting";

// Written by the HealthCheck job; null until a bucket is first measured.
export type S3BucketMetadata = {
    /** Total bytes across every object. */
    size: number;
    objects: number;
    /** When the provider took this snapshot (ISO); provider usage APIs lag behind writes. */
    measuredAt: string;
};

// Private state of `bucket` resources. Never return this table through resource/project APIs.
export const s3Buckets = t.pgTable(
    "s3_buckets",
    {
        resourceId: t
            .uuid("resource_id")
            .primaryKey()
            .references(() => resources.id, { onDelete: "cascade" }),
        // No cascade: deleting a connection would lose the credentials needed to revoke keys.
        // Migration makes this FK deferred so organization-wide cascades can finish.
        connectionId: t
            .uuid("connection_id")
            .notNull()
            .references(() => s3Connections.id, { onDelete: "no action" }),
        name: t.text("name").notNull(),
        // False for imported buckets: Clowder verifies access instead of creating, and never deletes them.
        managed: t.boolean("managed").notNull().default(true),
        status: t.text("status").$type<S3BucketStatus>().notNull(),
        // Durable outbox: a new request time is a new job, so retries are not deduplicated away.
        requestedAt: t.timestamp("requested_at", { withTimezone: true }).notNull(),
        error: t.text("error"),
        // Provider key ID and its encrypted key pair; null when the provider shares connection keys.
        keyId: t.text("key_id"),
        encryptedCredentials: t.text("encrypted_credentials"),
        metadata: t.jsonb("metadata").$type<S3BucketMetadata>(),
        // Storage limit in bytes; null means unlimited. Enforced only where the provider supports it.
        quota: t.bigint("quota", { mode: "number" }),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t.unique("s3_buckets_connection_name_uidx").on(table.connectionId, table.name),
        t.check(
            "s3_buckets_status_check",
            sql`${table.status} in ('provisioning', 'ready', 'failed', 'deleting')`,
        ),
    ],
);

// Where a sandbox runs: "uncloud" is the project's own cluster. Widen the checks below with each
// new provider integration.
export type SandboxProvider = "uncloud";

// Images an organization adds per provider; the API also offers a built-in Debian one (see `sandboxesRouter`).
export const sandboxImages = t.pgTable(
    "sandbox_images",
    {
        id: t.uuid("id").primaryKey(),
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        provider: t.text("provider").$type<SandboxProvider>().notNull(),
        name: t.text("name"),
        // An OCI reference on Uncloud, the provider's own image ID elsewhere; also its label in the UI.
        image: t.text("image").notNull(),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t
            .unique("sandbox_images_organization_image_uidx")
            .on(table.organizationId, table.provider, table.image),
        t.check("sandbox_images_provider_check", sql`${table.provider} in ('uncloud')`),
    ],
);

export type SandboxStatus = "provisioning" | "running" | "stopped" | "failed" | "destroying";

// A sandbox's disk on an Uncloud cluster. It outlives its sandbox so a new one can reuse it.
/**
 * A Docker volume Clowder keeps track of: a sandbox's disk, or one left on the machines by a
 * destroyed sandbox or a deleted resource, so its data stays reachable until someone deletes it.
 */
export const volumes = t.pgTable(
    "volumes",
    {
        id: t.uuid("id").primaryKey(),
        clusterId: t
            .uuid("cluster_id")
            .notNull()
            .references(() => clusters.id, { onDelete: "cascade" }),
        // Its Docker name on the machines, such as `sandbox-<slug>-data`.
        name: t.text("name").notNull(),
        // Where a sandbox's volume lives; null until its first deploy places it, or for a volume
        // on several machines.
        machine: t.text("machine"),
        // Its card on the canvas while nothing uses it; null while a sandbox mounts it. Deleting the
        // card deletes this row first, so the database never forgets data still on the machines.
        // Migration makes this FK deferred so cluster and organization cascades can finish.
        resourceId: t
            .uuid("resource_id")
            .unique("volumes_resource_uidx")
            .references(() => resources.id),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
    },
    (table) => [t.unique("volumes_cluster_name_uidx").on(table.clusterId, table.name)],
);

/** A bucket a cluster's backups can go to: an S3 bucket resource in its internal project. */
export const backupBuckets = t.pgTable(
    "backup_buckets",
    {
        resourceId: t
            .uuid("resource_id")
            .primaryKey()
            .references(() => s3Buckets.resourceId, { onDelete: "cascade" }),
        clusterId: t
            .uuid("cluster_id")
            .notNull()
            .references(() => clusters.id, { onDelete: "cascade" }),
        // The one new backups go to unless another is picked.
        isDefault: t.boolean("is_default").notNull().default(false),
    },
    (table) => [
        t.index("backup_buckets_cluster_idx").on(table.clusterId),
        t
            .uniqueIndex("backup_buckets_default_uidx")
            .on(table.clusterId)
            .where(sql`${table.isDefault}`),
    ],
);

/**
 * What backs a volume up: its files with restic, the Postgres in it with WAL-G, or a dump of the
 * MySQL or MariaDB in it with restic.
 */
export type BackupKind = "volume" | "postgres" | "mysql";

export type BackupRunStatus = "running" | "completed" | "failed";

/** How many of a volume's newest backups stay past `keep_days`, like restic's --keep options. */
export type BackupKeep = {
    last?: number;
    hourly?: number;
    daily?: number;
    weekly?: number;
    monthly?: number;
    yearly?: number;
};

/** The database server a backup came from, as the agent saw it; restoring needs the same one. */
export type BackupSource = {
    image: string;
    mount: string;
    data: string;
    owner: string;
    /** What a new MySQL or MariaDB has to start with to be like it. */
    options?: string[];
    /** Identifies the database itself, which a new one in its place doesn't share. */
    system?: string;
};

/**
 * One volume's backups in one bucket, made by the agent on the volume's machine. Moving them to
 * another bucket turns the row off and starts a new one, so what's in the old bucket stays restorable.
 */
export const backups = t.pgTable(
    "backups",
    {
        // Also names its prefix in the bucket.
        id: t.uuid("id").primaryKey(),
        clusterId: t
            .uuid("cluster_id")
            .notNull()
            .references(() => clusters.id, { onDelete: "cascade" }),
        // No cascade: a bucket stays while anything in it can be restored.
        // Migration makes this FK deferred so cluster and organization cascades can finish.
        bucketId: t
            .uuid("bucket_id")
            .notNull()
            .references(() => backupBuckets.resourceId),
        // Null once the resource is deleted; its backups are kept until `expires_at`. Always null
        // when `external`.
        resourceId: t.uuid("resource_id").references(() => resources.id, { onDelete: "set null" }),
        // Where it was last, which decides who may see it and where a restore goes.
        projectId: t.uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
        environmentId: t
            .uuid("environment_id")
            .references(() => environments.id, { onDelete: "set null" }),
        // Of a volume no resource has, such as one of a service deployed with `uc`.
        external: t.boolean("external").notNull().default(false),
        kind: t.text("kind").$type<BackupKind>().notNull(),
        // The volume in the resource's Compose file, and its Docker name on the machine.
        volume: t.text("volume").notNull(),
        dockerVolume: t.text("docker_volume").notNull(),
        // The Uncloud service of a database backup.
        service: t.text("service"),
        // JSON of what a restored database is created from, Variables included, so it outlives
        // the resource. See `BackupResource`.
        resource: encryptedText("resource", "backup-resource", "clowder").notNull(),
        // Encrypts everything in the bucket: 32 bytes in hex.
        key: encryptedText("key", "backup-key", "clowder").notNull(),
        // False once turned off, moved to another bucket or left by its deleted resource.
        enabled: t.boolean("enabled").notNull().default(true),
        // Five fields, read in `time_zone`.
        cron: t.text("cron").notNull(),
        timeZone: t.text("time_zone").notNull(),
        // Every backup stays this long, and a volume's newest ones per `keep` after that.
        keepDays: t.integer("keep_days").notNull(),
        keep: t.jsonb("keep").$type<BackupKeep>().notNull().default({}),
        pitr: t.boolean("pitr").notNull().default(false),
        // Whose agent may still work on it: set before its plan lists it, and null again once that
        // agent has let go of it. Nothing in the bucket is deleted before.
        machineId: t.text("machine_id"),
        // A new value asks the agent for a backup right now; null again once that one is over.
        request: t.uuid("request"),
        storedBytes: t.bigint("stored_bytes", { mode: "number" }).notNull().default(0),
        // When the agent wants to back it up again; in the past when that's overdue.
        nextAt: t.timestamp("next_at", { withTimezone: true }),
        // The times a Postgres backup with point-in-time recovery can go back to.
        pitrFrom: t.timestamp("pitr_from", { withTimezone: true }),
        pitrTo: t.timestamp("pitr_to", { withTimezone: true }),
        // Why it isn't backed up as asked; null while all is well. Changes are notified.
        problem: t.text("problem"),
        // When everything it has in the bucket is deleted; null keeps it.
        expiresAt: t.timestamp("expires_at", { withTimezone: true }),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
    },
    (table) => [
        t.index("backups_cluster_idx").on(table.clusterId),
        t.index("backups_bucket_idx").on(table.bucketId),
        t.index("backups_resource_idx").on(table.resourceId),
        t
            .uniqueIndex("backups_enabled_volume_uidx")
            .on(table.resourceId, table.volume)
            .where(sql`${table.enabled}`),
        t
            .uniqueIndex("backups_enabled_external_uidx")
            .on(table.clusterId, table.dockerVolume)
            .where(sql`${table.enabled} and ${table.external}`),
        t.check("backups_kind_check", sql`${table.kind} in ('volume', 'postgres', 'mysql')`),
    ],
);

/** Every backup the agent made or tried to. */
export const backupRuns = t.pgTable(
    "backup_runs",
    {
        // The agent's.
        id: t.text("id").primaryKey(),
        backupId: t
            .uuid("backup_id")
            .notNull()
            .references(() => backups.id, { onDelete: "cascade" }),
        trigger: t.text("trigger").$type<"schedule" | "manual">().notNull(),
        kind: t.text("kind").$type<"full" | "delta" | "snapshot">().notNull(),
        status: t.text("status").$type<BackupRunStatus | "stopped">().notNull(),
        startedAt: t.timestamp("started_at", { withTimezone: true }).notNull(),
        finishedAt: t.timestamp("finished_at", { withTimezone: true }),
        // Names the backup in its bucket.
        snapshot: t.text("snapshot"),
        addedBytes: t.bigint("added_bytes", { mode: "number" }).notNull().default(0),
        error: t.text("error"),
        source: t.jsonb("source").$type<BackupSource>(),
        // JSON of the resource a database backup was made of, for a restore: see `backups.resource`.
        resource: encryptedText("resource", "backup-resource", "clowder"),
        // Whose agent made it, and has its log.
        machineId: t.text("machine_id"),
        // Got too old and was removed from the bucket.
        expired: t.boolean("expired").notNull().default(false),
        expiredAt: t.timestamp("expired_at", { withTimezone: true }),
    },
    (table) => [
        t.index("backup_runs_backup_idx").on(table.backupId, table.startedAt),
        // Every sync asks what is running, and finished ones are kept.
        t
            .index("backup_runs_running_idx")
            .on(table.backupId)
            .where(sql`${table.status} = 'running'`),
    ],
);

/** A restore into a new volume, which becomes a volume card or a new database. */
export const backupRestores = t.pgTable(
    "backup_restores",
    {
        id: t.uuid("id").primaryKey(),
        backupId: t
            .uuid("backup_id")
            .notNull()
            .references(() => backups.id, { onDelete: "cascade" }),
        // The backup to restore, or the time to go back to.
        runId: t.text("run_id").references(() => backupRuns.id, { onDelete: "set null" }),
        target: t.timestamp("target", { withTimezone: true }),
        // The restored resource's name, and the slug its services and volume get.
        name: t.text("name").notNull(),
        slug: t.text("slug").notNull(),
        dockerVolume: t.text("docker_volume").notNull(),
        machine: t.text("machine").notNull(),
        // Null for an external backup, which is restored to a volume without a card.
        projectId: t.uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
        environmentId: t
            .uuid("environment_id")
            .references(() => environments.id, { onDelete: "cascade" }),
        // What it was restored to; null until it's done.
        resourceId: t.uuid("resource_id").references(() => resources.id, { onDelete: "set null" }),
        status: t.text("status").$type<BackupRunStatus>().notNull().default("running"),
        error: t.text("error"),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        finishedAt: t.timestamp("finished_at", { withTimezone: true }),
    },
    (table) => [t.index("backup_restores_backup_idx").on(table.backupId)],
);

// Private state of `sandbox` resources, like `s3_buckets`. Never return this table through
// resource/project APIs. Each provisioning or destroy attempt is a deployment of the resource.
export const sandboxes = t.pgTable(
    "sandboxes",
    {
        resourceId: t
            .uuid("resource_id")
            .primaryKey()
            .references(() => resources.id, { onDelete: "cascade" }),
        // Owns the slug namespace; projects only reach their organization through a cluster.
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        // An adjective-noun generated by the client, such as "brave-otter".
        // Its service and volume are `sandbox-<slug>` (see `sandboxServiceName`).
        slug: t.text("slug").notNull(),
        provider: t.text("provider").$type<SandboxProvider>().notNull(),
        // The Uncloud cluster it runs on, chosen by the user; null for other providers.
        clusterId: t.uuid("cluster_id").references(() => clusters.id, { onDelete: "cascade" }),
        // Uncloud machine name to pin it to; null lets Uncloud place it.
        machine: t.text("machine"),
        // Host port published to the container's port 22 on Uncloud.
        sshPort: t.integer("ssh_port"),
        // Where to SSH to: the machine's public IP, recorded once the sandbox runs.
        sshHost: t.text("ssh_host"),
        volumeId: t.uuid("volume_id").references(() => volumes.id, { onDelete: "set null" }),
        // The chosen image pinned to its digest at creation, so retries boot the same image.
        image: t.text("image").notNull(),
        status: t.text("status").$type<SandboxStatus>().notNull().default("provisioning"),
        // The provider's handle for it: the Uncloud service, or the provider's instance ID.
        externalId: t.text("external_id"),
        // Login is any of these. Authorized keys are public; the password is kept to re-provision
        // the sandbox and goes with the row.
        authorizedKeys: t.text("authorized_keys"),
        password: encryptedText("password", "sandbox-password"),
        // Docker runtime to run it with, such as `kata` or `runsc`; null uses the machine's default.
        runtime: t.text("runtime"),
        // Custom environment variables serialized as encrypted JSON (Record<string, string>).
        env: encryptedText("env", "sandbox-env"),
        // CPU limit (number of cores, e.g. 0.5 or 2); null for no limit.
        cpus: t.doublePrecision("cpus"),
        // Memory limit in Compose format (e.g. "512m", "2g"); null for no limit.
        memory: t.text("memory"),
        // When true, destroying the sandbox also deletes its Docker volume instead of keeping a card.
        ephemeral: t.boolean("ephemeral").notNull().default(false),
        // When set, the reaper destroys the sandbox once this time passes.
        expiresAt: t.timestamp("expires_at", { withTimezone: true }),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t.check("sandboxes_provider_check", sql`${table.provider} in ('uncloud')`),
        t.check(
            "sandboxes_status_check",
            sql`${table.status} in ('provisioning', 'running', 'stopped', 'failed', 'destroying')`,
        ),
        t.unique("sandboxes_organization_slug_uidx").on(table.organizationId, table.slug),
        // Uncloud's service name rule, with room for the `sandbox-` prefix.
        t.check(
            "sandboxes_slug_check",
            sql`${table.slug} ~ '^[a-z0-9]([-a-z0-9]*[a-z0-9])?$' and length(${table.slug}) <= 55`,
        ),
        t.check(
            "sandboxes_cluster_check",
            sql`(${table.provider} = 'uncloud') = (${table.clusterId} is not null and ${table.sshPort} is not null)`,
        ),
        t.check(
            "sandboxes_ssh_port_check",
            sql`${table.sshPort} is null or ${table.sshPort} between 1 and 65535`,
        ),
        // Destroying a sandbox deletes its row, so a taken port or volume is always a live one.
        t.unique("sandboxes_cluster_ssh_port_uidx").on(table.clusterId, table.sshPort),
        t.unique("sandboxes_volume_uidx").on(table.volumeId),
        t.index("sandboxes_expires_at_idx").on(table.expiresAt),
    ],
);

export type NotificationEvent =
    | "deployment.failed"
    | "deployment.succeeded"
    | "cluster.unhealthy"
    | "cluster.recovered"
    | "backup.failed"
    | "backup.recovered"
    | "resource.crashing"
    | "resource.recovered";

/** Where a channel delivers. Webhook URLs and bot tokens are credentials. */
export type NotificationChannelConfig =
    | { type: "discord"; webhookUrl: string }
    | { type: "slack"; webhookUrl: string }
    | { type: "telegram"; botToken: string; chatId: string }
    | { type: "ntfy"; serverUrl: string; topic: string; token?: string }
    | { type: "gchat"; webhookUrl: string }
    | { type: "webhook"; url: string; secret?: string };

export type NotificationChannelType = NotificationChannelConfig["type"];

/** What became of the last message sent to a channel. */
export type NotificationDelivery = {
    event: NotificationEvent | "test";
    title: string;
    /** When it was sent, in ISO 8601. */
    at: string;
    /** Null when it arrived. */
    error: string | null;
};

// Where an organization's notifications are sent. The destination is never returned to
// the browser; it can only be replaced.
export const notificationChannels = t.pgTable(
    "notification_channels",
    {
        id: t.uuid("id").primaryKey(),
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        name: t.text("name").notNull(),
        type: t.text("type").$type<NotificationChannelType>().notNull(),
        // JSON of `NotificationChannelConfig`, including its type.
        config: encryptedText("config", "notification-channel").notNull(),
        events: t.jsonb("events").$type<NotificationEvent[]>().notNull(),
        enabled: t.boolean("enabled").notNull().default(true),
        // Null until the first message, and again once its destination changes.
        lastDelivery: t.jsonb("last_delivery").$type<NotificationDelivery>(),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t.index("notification_channels_organization_idx").on(table.organizationId),
        t.check(
            "notification_channels_type_check",
            sql`${table.type} in ('discord', 'slack', 'telegram', 'ntfy', 'gchat', 'webhook')`,
        ),
    ],
);

/**
 * Problems of clusters and crash loops that are over, for the bell's Resolved tab. Failed deployments
 * that were fixed are read from `deployments`.
 */
export const resolvedProblems = t.pgTable(
    "resolved_problems",
    {
        id: t.uuid("id").primaryKey(),
        clusterId: t
            .uuid("cluster_id")
            .notNull()
            .references(() => clusters.id, { onDelete: "cascade" }),
        // The resource that kept restarting; null when it was about the cluster.
        resourceId: t.uuid("resource_id").references(() => resources.id, { onDelete: "cascade" }),
        // Null for a crash loop.
        problem: t.text("problem").$type<ClusterHealthProblem>(),
        issues: t.jsonb("issues").$type<string[]>().notNull().default([]),
        startedAt: t.timestamp("started_at", { withTimezone: true }).notNull(),
        resolvedAt: t.timestamp("resolved_at", { withTimezone: true }).notNull(),
    },
    (table) => [
        t.index("resolved_problems_cluster_idx").on(table.clusterId, table.resolvedAt.desc()),
        t.index("resolved_problems_resource_idx").on(table.resourceId),
        t.check(
            "resolved_problems_subject_check",
            sql`(${table.resourceId} is null) <> (${table.problem} is null)`,
        ),
    ],
);

export * from "./auth";

// OpenID Connect sign-ins; an organization may have several. Only instance admins manage these: Better Auth links a
// login to any existing account whose email the IdP vouches for, so whoever controls the IdP and
// its domains can sign in as those users.
export const oidcProviders = t.pgTable(
    "oidc_providers",
    {
        id: t.uuid("id").primaryKey(),
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        name: t.text("name").notNull(),
        issuer: t.text("issuer").notNull(),
        clientId: t.text("client_id").notNull(),
        clientSecret: encryptedText("client_secret", "oidc-client-secret").notNull(),
        // Lowercase email domains that sign in here. No two providers share one.
        domains: t.text("domains").array().notNull(),
        enabled: t.boolean("enabled").notNull().default(true),
        allowPasswordLogin: t.boolean("allow_password_login").notNull().default(true),
        // Treats the IdP's emails as verified, so a first sign-in attaches to an existing account
        // with that email even when the IdP doesn't send `email_verified`.
        linkAccounts: t.boolean("link_accounts").notNull().default(false),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t.index("oidc_providers_organization_idx").on(table.organizationId),
        t.index("oidc_providers_domains_idx").using("gin", table.domains),
    ],
);

/**
 * Who did what in an organization, or to the whole install. Names are snapshots and ids have no foreign keys, so an entry
 * outlives its actor and target. Inputs are never stored: they carry Variables and credentials.
 */
export const auditLogs = t.pgTable(
    "audit_logs",
    {
        id: t.bigserial("id", { mode: "number" }).primaryKey(),
        // Null for what an instance admin did to the install itself, like banning a user.
        organizationId: t
            .text("organization_id")
            .references(() => organization.id, { onDelete: "cascade" }),
        actorType: t.text("actor_type").$type<"user" | "api_key">().notNull(),
        actorId: t.text("actor_id").notNull(),
        actorName: t.text("actor_name"),
        actorEmail: t.text("actor_email"),
        ipAddress: t.text("ip_address"),
        action: t.text("action").$type<AuditAction>().notNull(),
        targetType: t.text("target_type").$type<AuditTargetType>().notNull(),
        targetId: t.text("target_id"),
        targetName: t.text("target_name"),
        // Set for what happens in a project, which its Activity panel shows.
        projectId: t.uuid("project_id"),
        // Inputs an action lists as safe to keep, like a machine's id or a new role.
        details: t.jsonb("details").$type<Record<string, string | number | boolean>>(),
        // Written as "started" before the action runs. One that stays so never reported back: the
        // server stopped midway, so it may or may not have happened.
        outcome: t
            .text("outcome")
            .$type<"started" | "success" | "failure">()
            .notNull()
            .default("started"),
        errorCode: t.text("error_code"),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
    },
    (table) => [
        t.index("audit_logs_organization_idx").on(table.organizationId, table.id),
        t
            .index("audit_logs_organization_actor_idx")
            .on(table.organizationId, table.actorId, table.id.desc()),
        t
            .index("audit_logs_organization_created_at_idx")
            .on(table.organizationId, table.createdAt.desc()),
        t.index("audit_logs_project_idx").on(table.projectId, table.createdAt.desc()),
        // What moved or was copied into a project, for its Activity panel. Not partial: Postgres
        // keeps no usable statistics for a partial one here and scans the table instead.
        t.index("audit_logs_to_project_idx").on(sql`lower(${table.details}->>'toProjectId')`),
        t.index("audit_logs_created_at_idx").on(table.createdAt),
        t.check(
            "audit_logs_outcome_check",
            sql`${table.outcome} in ('started', 'success', 'failure')`,
        ),
    ],
);

/**
 * Projects a targeted API key (`apikey.target_scope = 'selected'`) may access.
 * `allEnvironments = true` grants every environment in the project, including future ones;
 * `false` restricts access to the rows in `api_key_environments`.
 */
export const apiKeyProjects = t.pgTable(
    "api_key_projects",
    {
        apiKeyId: t
            .text("api_key_id")
            .notNull()
            .references(() => apikey.id, { onDelete: "cascade" }),
        projectId: t
            .uuid("project_id")
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        allEnvironments: t.boolean("all_environments").notNull().default(true),
    },
    (table) => [
        t.primaryKey({ columns: [table.apiKeyId, table.projectId] }),
        t.index("api_key_projects_project_idx").on(table.projectId),
    ],
);

/**
 * What a member may do, and where. Without a project a grant covers the whole organization, and
 * without an environment the whole project, future ones included. Grants only add up, and a member
 * without any can do nothing. Owners can do everything, whatever they have here.
 */
export const memberGrants = t.pgTable(
    "member_grants",
    {
        id: t.uuid("id").primaryKey().defaultRandom(),
        memberId: t
            .text("member_id")
            .notNull()
            .references(() => member.id, { onDelete: "cascade" }),
        projectId: t.uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
        environmentId: t
            .uuid("environment_id")
            .references(() => environments.id, { onDelete: "cascade" }),
        permissions: t.jsonb("permissions").$type<MemberPermissions>().notNull(),
    },
    (table) => [
        t
            .unique("member_grants_target_uidx")
            .on(table.memberId, table.projectId, table.environmentId)
            .nullsNotDistinct(),
        t.index("member_grants_project_idx").on(table.projectId),
        t.index("member_grants_environment_idx").on(table.environmentId),
        t.check(
            "member_grants_environment_check",
            sql`${table.environmentId} is null or ${table.projectId} is not null`,
        ),
    ],
);

/** Specific environments a targeted API key may access when `all_environments` is false. */
export const apiKeyEnvironments = t.pgTable(
    "api_key_environments",
    {
        apiKeyId: t
            .text("api_key_id")
            .notNull()
            .references(() => apikey.id, { onDelete: "cascade" }),
        projectId: t
            .uuid("project_id")
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        environmentId: t
            .uuid("environment_id")
            .notNull()
            .references(() => environments.id, { onDelete: "cascade" }),
    },
    (table) => [
        t.primaryKey({ columns: [table.apiKeyId, table.environmentId] }),
        t
            .foreignKey({
                columns: [table.apiKeyId, table.projectId],
                foreignColumns: [apiKeyProjects.apiKeyId, apiKeyProjects.projectId],
                name: "api_key_environments_project_fk",
            })
            .onDelete("cascade"),
        t.index("api_key_environments_key_project_idx").on(table.apiKeyId, table.projectId),
        t.index("api_key_environments_environment_idx").on(table.environmentId),
    ],
);

/** What an organization's deployments and builders sign in to private registries with. */
export const registryLogins = t.pgTable(
    "registry_logins",
    {
        id: t.uuid("id").primaryKey(),
        organizationId: t
            .text("organization_id")
            .notNull()
            .references(() => organization.id, { onDelete: "cascade" }),
        // As `parseImageReference` returns it, so Docker Hub is always `registry-1.docker.io`.
        registry: t.text("registry").notNull(),
        username: t.text("username").notNull(),
        password: encryptedText("password", "registry-login", "clowder").notNull(),
        createdAt: t
            .timestamp("created_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date()),
        updatedAt: t
            .timestamp("updated_at", { withTimezone: true })
            .notNull()
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (table) => [
        t
            .unique("registry_logins_organization_registry_uidx")
            .on(table.organizationId, table.registry),
    ],
);
