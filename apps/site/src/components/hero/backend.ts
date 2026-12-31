import type { AppRouterClient } from "@clowder/api/routers/index";
import { ORPCError } from "@orpc/client";
import { observability } from "./metrics-api";
import { containerNames, machine, scriptFor, type ScriptLine } from "./scripts";

// The hero's API: one project on one cluster, kept in memory. The dashboard's own components call
// it exactly as they call the real one (the palette creates, the apply bar deploys, panels stream
// logs), and deployments play their scripts in real time, so every badge, timer and log line the
// dashboard shows is its own.

/** A streamed output is any async iterable of its events; the client only iterates it. */
type Answer<O> = O extends AsyncIterable<infer E> ? AsyncIterable<E> : O;

export type Handlers<T> = {
    [K in keyof T]?: T[K] extends (...args: infer A) => Promise<infer O>
        ? (input: A[0], signal?: AbortSignal) => Answer<O> | Promise<Answer<O>>
        : Handlers<T[K]>;
};

type Out<
    G extends keyof AppRouterClient,
    P extends keyof AppRouterClient[G],
> = AppRouterClient[G][P] extends (...args: never[]) => Promise<infer O> ? O : never;

type ResourceRow = Out<"resources", "listResources">[number];

type GraphEntry = Out<"resources", "getProjectGraph">["resources"][number];

type Deployment = Out<"cluster", "getDeployment">;

type DeploymentRow = Omit<Deployment, "logs" | "projectId" | "projectName" | "resourceName">;

type LogRow = Deployment["logs"][number];

const projectId = "shop";

const clusterId = "production";

const epoch = new Date("2026-12-01T09:00:00Z");

/** A resource as the story knows it; the API's rows are derived from it. */
export interface Resource {
    id: string;
    name: string;
    type: "compose" | "database" | "bucket";
    engine: string | null;
    image: string;
    template?: string;
    git?: string;
    domain?: string;
    volume?: string;
    exporter?: string;
    references: string[];
    replicas: number;
    /** Created but never deployed: a "New" card in the draft. */
    isNew: boolean;
    /** Saved changes the next deploy ships, like a new replica count. */
    pending: boolean;
    deploymentId: string | null;
}

export interface Run {
    deployment: DeploymentRow;
    resourceName: string;
    logs: LogRow[];
    script: ScriptLine[];
    startedAt: number;
}

/** Where each card goes, so the project grows into a tidy canvas: apps on the left, data to the right. */
export const places = new Map(
    Object.entries({
        storefront: { x: 0, y: 0 },
        postgresql: { x: 408, y: 0 },
        clickhouse: { x: 816, y: 0 },
        worker: { x: 0, y: 336 },
        redis: { x: 408, y: 336 },
        uploads: { x: 816, y: 336 },
        invoices: { x: 840, y: 384 },
        backups: { x: 864, y: 432 },
    }),
);

type Kind = Omit<Resource, "id" | "name" | "replicas" | "isNew" | "pending" | "deploymentId">;

/** What each new resource is, by the name the dashboard creates it with. */
const kinds = new Map<string, Kind>(
    Object.entries({
        storefront: {
            type: "compose",
            engine: null,
            image: "clowder.internal/shop/storefront",
            git: "acme/storefront",
            domain: "shop.example.com",
            references: [],
        },
        worker: {
            type: "compose",
            engine: null,
            image: "clowder.internal/shop/worker",
            git: "acme/worker",
            references: ["postgresql", "redis", "uploads"],
        },
        postgresql: {
            type: "database",
            engine: "postgresql",
            image: "postgres:18-alpine",
            template: "postgresql",
            volume: "postgres-data",
            exporter: "postgres-metrics",
            references: [],
        },
        redis: {
            type: "database",
            engine: "redis",
            image: "redis:8-alpine",
            template: "redis",
            volume: "redis-data",
            references: [],
        },
        clickhouse: {
            type: "database",
            engine: "clickhouse",
            image: "clickhouse/clickhouse-server:26.9",
            template: "clickhouse",
            volume: "clickhouse-data",
            references: [],
        },
        uploads: { type: "bucket", engine: null, image: "", references: [] },
        invoices: { type: "bucket", engine: null, image: "", references: [] },
        backups: { type: "bucket", engine: null, image: "", references: [] },
    }),
);

// The database templates the add palette lists, as the bundled catalog describes them.
const templates = (
    [
        ["postgresql", "PostgreSQL", "/icons/postgresql.svg"],
        ["redis", "Redis", "/icons/redis.svg"],
        ["mariadb", "MariaDB", null],
        ["mongodb", "MongoDB", null],
    ] as const
).map(([engine, name, logo]) => ({
    appId: engine,
    name,
    description: `${name} database`,
    tags: [],
    resources: {},
    type: "database" as const,
    engine,
    logo,
    versions: [{ version: "1", kubernetes: false, services: [], secrets: [], required: [] }],
}));

const resources = new Map<string, Resource>();

const runs = new Map<string, Run>();

let logId = 0;

const listeners = new Set<() => void>();

function changed() {
    for (const listener of listeners) listener();
}

/** Empties the project, for the story's next loop. */
// Bumped by reset(), so a create still pending from the chapter before can't land in the next one.
let generation = 0;

export function reset() {
    generation++;
    resources.clear();
    runs.clear();
    changed();
}

function create(name: string) {
    const id = name.toLowerCase();
    const kind = kinds.get(id);

    if (!kind) throw new ORPCError("BAD_REQUEST", { message: `${name} isn't part of the demo` });

    const item: Resource = {
        id,
        name: id,
        ...kind,
        replicas: 1,
        isNew: true,
        pending: false,
        deploymentId: null,
    };

    resources.set(id, item);
    changed();

    return item;
}

/** Creates resources the way the API does for an agent or a teammate, outside this dashboard. */
export function createResources(names: string[]) {
    for (const name of names) create(name);
}

/** Saves an edit the next deploy ships, like the Variables or Compose tab would. */
export function edit(id: string, change: { replicas?: number; references?: string[] }) {
    const item = resources.get(id);

    if (!item) return;

    Object.assign(item, change, { pending: true });
    changed();
}

/** The deployment a resource's panel would open, once it has one. */
export function latestDeployment(id: string) {
    return resources.get(id)?.deploymentId ?? null;
}

/** True once every deployment has finished. */
export function settled() {
    return [...runs.values()].every((run) => run.deployment.status === "ready");
}

function deploymentStatus(item: Resource) {
    return item.deploymentId ? (runs.get(item.deploymentId)?.deployment.status ?? null) : null;
}

function row(item: Resource): ResourceRow {
    const run = item.deploymentId ? runs.get(item.deploymentId) : undefined;
    const bucket = item.type === "bucket";
    const status = deploymentStatus(item);

    return {
        id: item.id,
        name: item.name,
        description: null,
        icon: null,
        type: item.type,
        engine: item.engine,
        projectId,
        groupId: null,
        gitBranch: item.git ? "main" : null,
        gitRevision: null,
        gitConnectionId: item.git ? "github" : null,
        gitCommittable: false,
        createdAt: epoch,
        updatedAt: epoch,
        deploymentId: bucket ? null : item.deploymentId,
        // SAFETY: runs only ever hold "queued", "running" or "ready".
        deploymentStatus: bucket ? null : (status as ResourceRow["deploymentStatus"]),
        deploymentProgress: null,
        deploymentCreatedAt: run?.deployment.createdAt ?? null,
        deploymentFinishedAt: run?.deployment.finishedAt ?? null,
        deploymentSource: run?.deployment.metadata?.source ?? null,
        bucketStatus:
            bucket && !item.isNew ? (status === "ready" ? "ready" : "provisioning") : null,
        sandboxStatus: null,
        namespace: null,
    };
}

function graphEntry(item: Resource): GraphEntry {
    const volumes = item.volume ? [item.volume] : [];

    const service = (name: string, image: string, own: string[]) => ({
        name,
        image,
        template: item.template,
        dependsOn: [],
        volumes: own,
        binds: [],
        configs: [],
        isNew: item.isNew,
        domains: name === item.name && item.domain ? [item.domain] : [],
        internalHostname: item.isNew ? null : `${name}.internal`,
        replicas: name === item.name ? item.replicas : 1,
    });

    return {
        id: item.id,
        draftOnly: item.isNew,
        pendingDelete: false,
        // The API counts a never-deployed draft as a change, so the apply bar offers to ship it.
        changed: item.isNew || item.pending,
        removed: [],
        parseError: false,
        references: item.references.filter((reference) => resources.has(reference)),
        volumes: volumes.map((name) => ({
            name,
            services: [item.name],
            mounts: [{ service: item.name, target: "/data" }],
        })),
        configs: [],
        services:
            item.type === "bucket"
                ? []
                : [
                      service(item.name, item.image, volumes),
                      // A database's exporter, which the canvas folds into a metrics tray.
                      ...(item.exporter
                          ? [
                                service(
                                    item.exporter,
                                    "prometheuscommunity/postgres-exporter:v0.17.1",
                                    [],
                                ),
                            ]
                          : []),
                  ],
    };
}

function start(item: Resource) {
    const deploymentId = crypto.randomUUID();
    const now = new Date();

    runs.set(deploymentId, {
        deployment: {
            id: deploymentId,
            clusterId,
            name: item.name,
            resourceId: item.id,
            status: "queued",
            jobId: deploymentId,
            spec: null,
            buildSpec: null,
            metadata: {
                source: item.git ? "github" : "docker",
                trigger: "manual",
                ...(item.git && { commit: { sha: "3f9c2e1a7d", message: "Add invoice export" } }),
            },
            configuration: null,
            error: null,
            progress: 0,
            createdAt: now,
            updatedAt: now,
            finishedAt: null,
        },
        resourceName: item.name,
        logs: [],
        script: scriptFor(item),
        startedAt: now.getTime(),
    });

    item.deploymentId = deploymentId;
    item.isNew = false;
    item.pending = false;

    return deploymentId;
}

/** Plays every running deployment's script up to now. */
function tick() {
    let moved = false;

    for (const run of runs.values()) {
        if (run.deployment.status === "ready") continue;

        const elapsed = (Date.now() - run.startedAt) / 1000;
        const due = run.script.slice(run.logs.length).filter((line) => line.at <= elapsed);

        for (const line of due)
            run.logs.push({
                id: ++logId,
                deploymentId: run.deployment.id,
                stream: "stdout",
                text: line.text,
                createdAt: new Date(run.startedAt + line.at * 1000),
                metadata: { level: "info", event: line.event },
            });

        const finished = run.logs.length === run.script.length;
        const status = finished ? "ready" : run.logs.length > 1 ? "running" : "queued";

        if (!due.length && status === run.deployment.status) continue;

        moved = true;
        run.deployment = {
            ...run.deployment,
            status,
            progress: Math.round((run.logs.length / run.script.length) * 100),
            updatedAt: new Date(),
            finishedAt: finished ? new Date() : null,
        };
    }

    if (moved) changed();
}

setInterval(tick, 100);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Yields `next()` now and after every change, like the API's live streams, until it returns undefined or the caller stops. */
async function* changes<T>(next: () => T | undefined, signal?: AbortSignal) {
    let wake: () => void = () => {};

    const listener = () => wake();

    listeners.add(listener);

    try {
        while (!signal?.aborted) {
            const value = next();

            if (value === undefined) return;

            yield value;

            await new Promise<void>((resolve) => {
                const done = () => {
                    signal?.removeEventListener("abort", done);
                    resolve();
                };

                wake = done;
                signal?.addEventListener("abort", done, { once: true });
            });
        }
    } finally {
        listeners.delete(listener);
    }
}

const project = () => ({
    id: projectId,
    name: "shop",
    description: null,
    clusterId,
    clusterName: "production",
    clusterKind: "uncloud" as const,
    clusterCapabilities: null,
    createdAt: epoch,
    updatedAt: epoch,
    isInternal: false,
    canvasLayout: Object.fromEntries(
        [...resources.keys()].flatMap((id) => {
            const place = places.get(id);

            return place ? [[id, place]] : [];
        }),
    ),
    managedResourceId: null,
});

function snapshot(run: Run): Deployment {
    return {
        ...run.deployment,
        projectId,
        projectName: "shop",
        resourceName: run.resourceName,
        logs: run.logs,
    };
}

const environments = [
    {
        id: projectId,
        name: "production",
        namespace: null,
        parentId: null,
        isPreview: false,
        hasPreviews: false,
    },
];

const handlers: Handlers<AppRouterClient> = {
    projects: {
        getProject: () => project(),
        listProjects: () => [{ ...project(), resourceCount: resources.size }],
        // Only the sidebar's notifications read it, and nothing fails in the story.
        listFailedResources: () => [],
        listCrashingResources: () => [],
    },
    resources: {
        listResources: () => [...resources.values()].map(row),
        listImageUpdates: () => [],
        getProjectGraph: () => ({
            databaseAccess: { query: true, write: true },
            resources: [...resources.values()].map(graphEntry),
            logos: {
                redis: "/icons/redis.svg",
                postgresql: "/icons/postgresql.svg",
                clickhouse: "/icons/clickhouse.svg",
            },
        }),
        listGroups: () => [],
        getProjectContainers: () => ({}),
        listTemplates: () => templates,
        getContainers: (input) => {
            const resource = resources.get(input.resourceId);
            const run = resource?.deploymentId ? runs.get(resource.deploymentId) : undefined;

            if (!resource || run?.deployment.status !== "ready") return [];

            return containerNames(resource.name, resource.replicas).map((name) => ({
                machineId: machine,
                machineName: machine,
                container: {
                    Id: name,
                    Name: `/${name}`,
                    Config: { Image: resource.image },
                    State: { Status: "running", Health: { Status: "healthy" } },
                },
            }));
        },
        getImageSizes: () => ({}),
        createResource: async (input) => {
            const started = generation;

            await pause(150);

            if (started !== generation)
                throw new ORPCError("CONFLICT", { message: "The demo moved on." });

            const item = create(input.name);

            return {
                id: item.id,
                name: item.name,
                slug: item.id,
                description: null,
                icon: null,
                type: item.type,
                spec: null,
                draftSpec: null,
                draftConfigFiles: null,
                pendingDelete: false,
                settings: null,
                gitConnectionId: item.git ? "github" : null,
                gitSource: null,
                projectId,
                groupId: null,
                createdAt: epoch,
                updatedAt: epoch,
            };
        },
        deploy: ({ resourceId }) => {
            const item = resources.get(resourceId);

            if (!item) throw new ORPCError("NOT_FOUND");

            const id = start(item);

            changed();

            return { id, status: "queued" as const };
        },
    },
    backups: { active: () => [] },
    cluster: {
        listUnhealthyClusters: () => [],
        listAllDeployments: (input) => {
            const items = [...runs.values()]
                .filter(
                    (run) => !input?.resourceId || run.deployment.resourceId === input.resourceId,
                )
                .reverse()
                .map(({ deployment, resourceName }) => ({
                    id: deployment.id,
                    clusterId,
                    clusterName: "production",
                    name: deployment.name,
                    status: deployment.status,
                    spec: deployment.spec,
                    metadata: deployment.metadata,
                    error: deployment.error,
                    createdAt: deployment.createdAt,
                    updatedAt: deployment.updatedAt,
                    finishedAt: deployment.finishedAt,
                    resourceId: deployment.resourceId,
                    resourceName,
                    resourceIcon: null,
                    projectId,
                    projectName: "shop",
                    images: {},
                }));

            return { items, total: items.length };
        },
        getDeployment: ({ deploymentId }) => {
            const run = runs.get(deploymentId);

            if (!run) throw new ORPCError("NOT_FOUND");

            return snapshot(run);
        },
        streamDeployment: ({ deploymentId, afterId }, signal) => {
            let sent = afterId ?? 0;
            let done = false;

            return changes(() => {
                const run = runs.get(deploymentId);

                if (!run || done) return undefined;

                const logs = run.logs.filter((line) => line.id > sent);
                const complete = run.deployment.status === "ready";

                sent = logs.at(-1)?.id ?? sent;
                done = complete;

                return { deployment: run.deployment, logs, complete };
            }, signal);
        },
        watchDeployments: (_input, signal) =>
            changes(() => ({ deploymentId: null, projectId: null }), signal),
        ...observability(projectId, resources, runs),
    },
    environments: {
        listEnvironments: async () => environments,
        watchEnvironments: (_input, signal) => changes(() => environments, signal),
    },
    connections: {
        list: async () => {
            return {
                organizationId: "acme",
                connections: [
                    {
                        id: "github",
                        name: "acme",
                        provider: "github",
                        serverUrl: "https://github.com",
                        authType: "oauth",
                        account: null,
                        repositories: [],
                        hasCredentials: true,
                        createdAt: epoch,
                        updatedAt: epoch,
                    },
                ],
                oauthProviders: [],
            };
        },
        getRepositories: async () => {
            return {
                repositories: ["storefront", "worker", "docs", "infra"].map((name) => ({
                    name: `acme/${name}`,
                    url: `https://github.com/acme/${name}`,
                    defaultBranch: "main",
                })),
                truncated: false,
            };
        },
    },
};

/** Every handler by its procedure's path, like "resources.deploy". */
const routes = new Map(
    Object.entries(handlers).flatMap(([group, procedures]) =>
        Object.entries(procedures ?? {}).map(
            ([name, handler]) => [[group, name].join("."), handler] as const,
        ),
    ),
);

/** Answers one call the way the API would, or rejects like a route the demo doesn't have. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- oRPC's ClientLink passes every input untyped; each handler declares its own from AppRouterClient.
export async function answer(path: string[], input: unknown, signal?: AbortSignal) {
    const handler = routes.get(path.join("."));

    if (!handler) {
        console.warn(`Hero API: no answer for ${path.join(".")}`);

        throw new ORPCError("NOT_IMPLEMENTED", {
            message: `${path.join(".")} isn't part of the demo`,
        });
    }

    // SAFETY: the client sends the input of the procedure at `path`, which is what its handler takes.
    // oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- the same untyped link boundary.
    return (handler as (input: unknown, signal?: AbortSignal) => Promise<unknown>)(input, signal);
}
