import { ORPCError } from "@orpc/server";
import { clusters, deployments, projects, resources } from "@clowder/db/schema/index";
import { unwrap } from "@clowder/uncloud";
import { and, eq, inArray } from "drizzle-orm";
import { isIPv6 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";

import type { Database } from "@clowder/db";
import {
    externalAddress,
    loadBalancersWork,
    manifestDatabase,
    withExternalService,
} from "@clowder/kubernetes/databases";
import { namespaceOf } from "../../environment-kind";
import { manifestServices } from "@clowder/kubernetes/services";
import { audit } from "../../audit";
import {
    clusterMiddleware,
    organizationProcedure,
    resourceMiddleware,
    resourceReadMiddleware,
    type ClusterTarget,
} from "../..";
import { scope, type Access } from "../../scopes";
import { canReadSecrets, HIDDEN_VALUE, hideSpecValues } from "../../secrets";
import {
    composePublishedPorts,
    enablePostgresPort,
    postgresService,
    publishedPortNumbers,
} from "@clowder/uncloud/compose-ports";
import {
    formatComposeFile,
    internalHostname,
    resourceComposePrefix,
} from "@clowder/uncloud/compose";
import { databaseEngine } from "../../databases";
import { lockedComposeResource, resourceEditInput } from "./git";
import { manifestPostgresEnv, postgresCredentials } from "./postgres";

type Resource = typeof resources.$inferSelect;

type KubernetesTarget = Extract<ClusterTarget, { kubernetes: unknown }>;

const POSTGRES_PORT = 5432;

const connectionInput = v.object({
    ...resourceEditInput,
    clusterId: v.pipe(v.string(), v.uuid()),
    // Kubernetes only: the user agreed to open the database on a port of every node.
    nodePort: v.optional(v.boolean()),
});

/** A PostgreSQL URL with the database's credentials; an IPv6 host goes in brackets. */
// Leaves a URL that still says where the database is.
const hiddenCredentials = {
    POSTGRES_USER: HIDDEN_VALUE,
    POSTGRES_PASSWORD: HIDDEN_VALUE,
    POSTGRES_DB: HIDDEN_VALUE,
};

function postgresUrl(env: Record<string, string | undefined>, host: string, port: number) {
    return `postgresql://${encodeURIComponent(env.POSTGRES_USER ?? "postgres")}:${encodeURIComponent(env.POSTGRES_PASSWORD ?? "")}@${isIPv6(host) ? `[${host}]` : host}:${port}/${encodeURIComponent(env.POSTGRES_DB ?? env.POSTGRES_USER ?? "postgres")}`;
}

/** Whether the published address in `spec` says the same without the file's values. */
function addressIsVisible(
    spec: string,
    { published }: NonNullable<ReturnType<typeof postgresService>>,
) {
    try {
        return isDeepStrictEqual(postgresService(hideSpecValues(spec))?.published, published);
    } catch {
        return false;
    }
}

/** Whether opening the database would take a NodePort, since load balancers get no address. */
async function needsNodePort(target: KubernetesTarget) {
    try {
        return !(await loadBalancersWork(
            target.kubernetes,
            target.distribution,
            AbortSignal.timeout(15_000),
        ));
    } catch (error) {
        throw new ORPCError("BAD_GATEWAY", {
            message: `Couldn't list the cluster's Services: ${error instanceof Error ? error.message : "the API server failed."}`,
        });
    }
}

/** Adds a `<statefulset>-external` Service to the manifests draft; the next deploy opens it. */
function enableKubernetesConnection(
    db: Database,
    access: Access,
    target: KubernetesTarget,
    input: v.InferOutput<typeof connectionInput>,
) {
    return db.transaction(async (tx) => {
        const resource = await lockedComposeResource(tx, access, input);
        let database;

        try {
            database = resource.draftSpec ? manifestDatabase(resource.draftSpec) : undefined;
        } catch {
            database = undefined;
        }

        if (databaseEngine(resource) !== "postgresql" || !resource.draftSpec || !database)
            throw new ORPCError("BAD_REQUEST", {
                message: "A PostgreSQL StatefulSet in the manifests draft is required.",
            });

        if (database.external) return resource;

        const nodePort = await needsNodePort(target);

        if (nodePort && !input.nodePort)
            throw new ORPCError("PRECONDITION_FAILED", {
                message:
                    "Clowder can't see a load balancer with an address on this cluster, so the database would open on a port of every node. Confirm that to continue.",
            });

        const draftSpec = withExternalService(
            resource.draftSpec,
            database,
            resource.id,
            nodePort ? "NodePort" : "LoadBalancer",
            POSTGRES_PORT,
        );

        const [updated] = await tx
            .update(resources)
            .set({ draftSpec })
            .where(eq(resources.id, resource.id))
            .returning();

        return updated!;
    });
}

/** A manifests database's URLs: its Service's DNS name, and its external Service's address. */
async function kubernetesConnection(
    db: Database,
    target: KubernetesTarget,
    clusterId: string,
    resource: Resource,
    access: Access,
) {
    if (databaseEngine(resource) !== "postgresql" || !resource.draftSpec) return null;

    const namespace = await namespaceOf(db, resource.environmentId);
    let database;
    let services;

    try {
        database = manifestDatabase(resource.draftSpec);
        services = manifestServices(resource.draftSpec, namespace);
    } catch {
        return null;
    }

    const host = services.find((service) => service.name === database?.name)?.internalHostname;

    if (!database || !host) return null;

    const env = canReadSecrets(access, resource)
        ? await manifestPostgresEnv(db, clusterId, resource, resource.draftSpec, access)
        : hiddenCredentials;

    const internal = postgresUrl(env, host, POSTGRES_PORT);

    if (!database.external)
        return {
            internal,
            external: null,
            externalPort: null,
            pendingDeployment: false,
            enabled: false,
            // Credentials still show when the API server can't say; enabling asks it again.
            nodePort: await needsNodePort(target).catch(() => true),
        };

    let deployed;

    try {
        deployed = resource.spec ? manifestDatabase(resource.spec) : undefined;
    } catch {
        // An unreadable deployed spec cannot confirm that the Service was deployed.
        deployed = undefined;
    }

    const pendingDeployment =
        deployed?.name !== database.name || deployed.external !== database.external;

    const address =
        pendingDeployment || !resource.spec
            ? null
            : await externalAddress(
                  target.kubernetes,
                  namespace,
                  resource.id,
                  resource.spec,
                  database,
                  POSTGRES_PORT,
                  AbortSignal.timeout(15_000),
              ).catch(() => null);

    return {
        internal,
        external: address?.host ? postgresUrl(env, address.host, address.port) : null,
        externalPort: address?.port ?? null,
        pendingDeployment,
        enabled: true,
        nodePort: database.external === "NodePort",
    };
}

export const resourceConnectionRouter = {
    /** Opens a PostgreSQL database to clients outside the cluster in its draft. */
    enableExternalConnection: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.expose", "resource"))
        .input(connectionInput)
        .use(resourceMiddleware)
        .use(clusterMiddleware)
        .handler(async ({ context: { access, db, target }, input }) => {
            if ("kubernetes" in target)
                return enableKubernetesConnection(db, access, target, input);

            const { uc } = target;

            return db.transaction(async (tx) => {
                // Serialize automatic port selection across every resource in this cluster.
                await tx
                    .select({ id: clusters.id })
                    .from(clusters)
                    .where(eq(clusters.id, input.clusterId))
                    .for("update");
                const resource = await lockedComposeResource(tx, access, input);

                if (databaseEngine(resource) !== "postgresql" || !resource.draftSpec?.trim())
                    throw new ORPCError("BAD_REQUEST", {
                        message: "A PostgreSQL Compose draft is required.",
                    });

                const { items } = await unwrap(
                    uc.GET("/api/v1/services", {
                        signal: AbortSignal.timeout(15_000),
                    }),
                );

                const saved = await tx
                    .select({ draftSpec: resources.draftSpec, spec: resources.spec })
                    .from(resources)
                    .innerJoin(projects, eq(resources.projectId, projects.id))
                    .where(eq(projects.clusterId, input.clusterId));

                const queued = await tx
                    .select({ spec: deployments.spec })
                    .from(deployments)
                    .where(
                        and(
                            eq(deployments.clusterId, input.clusterId),
                            inArray(deployments.status, ["queued", "running"]),
                        ),
                    );

                const occupied = new Set<number>();
                let draftSpec: string;

                try {
                    for (const row of saved) {
                        for (const spec of [row.draftSpec, row.spec]) {
                            if (spec?.trim())
                                for (const port of composePublishedPorts(spec)) occupied.add(port);
                        }
                    }

                    for (const row of queued) {
                        if (row.spec?.trim())
                            for (const port of composePublishedPorts(row.spec)) occupied.add(port);
                    }

                    for (const service of items) {
                        for (const entry of [...service.containers, ...service.hookContainers]) {
                            const inspection = v.parse(
                                v.object({
                                    Config: v.optional(
                                        v.object({
                                            Labels: v.optional(
                                                v.nullable(v.record(v.string(), v.string())),
                                            ),
                                        }),
                                    ),
                                }),
                                entry.container,
                            );

                            const ports =
                                inspection.Config?.Labels?.["uncloud.service.ports"] ?? "";

                            for (const spec of ports.split(",")) {
                                for (const port of publishedPortNumbers(spec.trim()))
                                    occupied.add(port);
                            }
                        }
                    }

                    draftSpec = enablePostgresPort(resource.draftSpec, occupied);
                    formatComposeFile(draftSpec, resourceComposePrefix(resource));
                } catch {
                    throw new ORPCError("BAD_REQUEST", {
                        message:
                            "Could not safely select an external port. Check the cluster's Compose drafts for invalid YAML or unresolved port variables, or configure a host port manually.",
                    });
                }

                const [updated] = await tx
                    .update(resources)
                    .set({ draftSpec })
                    .where(eq(resources.id, resource.id))
                    .returning();

                return updated!;
            });
        }),

    /** The database's URLs, from inside the cluster and, once opened, from outside it. */
    getConnection: organizationProcedure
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
            if ("kubernetes" in target)
                return kubernetesConnection(db, target, input.clusterId, resource, access);

            const { uc } = target;

            if (databaseEngine(resource) !== "postgresql" || !resource.draftSpec) return null;

            let service;

            try {
                service = postgresService(resource.draftSpec);
            } catch {
                return null;
            }

            if (!service) return null;

            const prefix = resourceComposePrefix(resource);

            const readable = canReadSecrets(access, resource);

            const env = readable
                ? await postgresCredentials(
                      db,
                      input.clusterId,
                      resource,
                      resource.draftSpec,
                      service.name,
                      access,
                  )
                : hiddenCredentials;

            const url = (host: string, port: number) => postgresUrl(env, host, port);

            const internal = url(internalHostname(service.name, prefix), 5432);

            if (!service.published)
                return {
                    internal,
                    external: null,
                    externalPort: null,
                    pendingDeployment: false,
                    enabled: false,
                    nodePort: false,
                };

            let deployedService;

            try {
                deployedService = resource.spec ? postgresService(resource.spec) : undefined;
            } catch {
                // An unreadable deployed spec cannot confirm that this port was deployed.
                deployedService = undefined;
            }

            const pendingDeployment =
                service.name !== deployedService?.name ||
                service.published.port !== deployedService?.published?.port ||
                service.published.host !== deployedService?.published?.host;

            // An anchor may use a hidden value in it.
            if (!readable && !addressIsVisible(resource.draftSpec, service))
                return {
                    internal,
                    external: null,
                    externalPort: null,
                    pendingDeployment,
                    enabled: true,
                    nodePort: false,
                };

            let host = service.published.host;

            if (!host) {
                const { data } = await uc.GET("/api/v1/machines", {
                    signal: AbortSignal.timeout(15_000),
                });

                const machines = data?.items ?? [];

                host =
                    machines.find((machine) => machine.publicIp)?.publicIp ?? machines[0]?.hostname;
            }

            return {
                internal,
                external: host ? url(host, service.published.port) : null,
                externalPort: service.published.port,
                pendingDeployment,
                enabled: true,
                nodePort: false,
            };
        }),
};
