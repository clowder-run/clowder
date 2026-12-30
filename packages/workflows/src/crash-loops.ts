import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import { clusters, type CrashLoops, environments, projects } from "@clowder/db/schema/index";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { clusterPods, namespacePods } from "@clowder/kubernetes/inventory";
import {
    environmentNamespace,
    RESOURCE_LABEL,
    WORKLOAD_LABEL,
} from "@clowder/kubernetes/manifests";
import { hasSidecar, ucClient, unwrap } from "@clowder/uncloud";
import { deployedServiceOwners } from "@clowder/uncloud/stale-services";
import { and, eq, isNull, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { queueCrashNotification } from "./notifications/send";

// Beside the health check, which needs most of the job's minute.
const CHECK_TIMEOUT_MS = 10_000;

// Seen restarting in this many checks within the window. A count wouldn't do: after a reboot, an app
// that starts before its database restarts a few times within seconds, then runs fine.
const LOOP_CHECKS = 3;

const WINDOW_MS = 15 * 60_000;

/** A container as one check sees it. */
export type SeenContainer = {
    id: string;
    service: string;
    /** Known on Kubernetes, where it's a label. */
    resourceId?: string;
    restarts: number;
    state: "running" | "restarting" | "stopped";
};

const NOTHING: CrashLoops = { restarts: {}, looping: {} };

/**
 * What a check changes: `stored` with what it saw, and the services that turned out to crash loop or
 * to have stopped doing so. `owners` finds the resource of a service, undefined when it has none.
 */
export async function nextCrashLoops(
    stored: CrashLoops,
    containers: SeenContainer[],
    now: number,
    /** Whether `containers` is all of them: Uncloud leaves out those on machines that are down. */
    complete: boolean,
    owners: () => Promise<ReadonlyMap<string, string>>,
) {
    const at = new Date(now).toISOString();
    const recent = (time: string) => now - Date.parse(time) < WINDOW_MS;
    const restarts: CrashLoops["restarts"] = {};
    const restarted = new Set<string>();
    const suspects = new Map<string, string>();

    for (const { id, service, restarts: count } of containers) {
        if (count === 0) continue;

        const before = stored.restarts[id];
        const rose = before !== undefined && count > before.count;

        // One seen for the first time may have restarted long ago.
        const seen =
            before && count >= before.count
                ? [...before.seen.filter(recent), ...(rose ? [at] : [])]
                : [];

        restarts[id] = { count, seen };

        if (rose) restarted.add(service);

        if (seen.length >= LOOP_CHECKS) suspects.set(service, seen[0]!);
    }

    const looping: CrashLoops["looping"] = {};
    const recovered: { service: string; resourceId: string }[] = [];
    const crashing: { service: string; resourceId: string }[] = [];

    const known = Object.keys(stored.looping);
    const isNew = [...suspects.keys()].some((service) => !stored.looping[service]);
    const isMissing = known.some((name) => !containers.some(({ service }) => service === name));
    // It parses every resource's Compose file, so only when something has to be looked up.
    const owned = isNew || (isMissing && !complete) ? await owners() : new Map<string, string>();

    for (const [service, loop] of Object.entries(stored.looping)) {
        const own = containers.filter((container) => container.service === service);

        if (own.length === 0) {
            // Its machine may be down, which says nothing about it. Otherwise it was removed.
            if (!complete && owned.get(service) === loop.resourceId) looping[service] = loop;
        } else if (restarted.has(service)) looping[service] = { ...loop, lastAt: at };
        else if (own.every(({ state }) => state === "stopped")) continue;
        else if (recent(loop.lastAt) || !own.some(({ state }) => state === "running"))
            looping[service] = loop;
        else recovered.push({ service, resourceId: loop.resourceId });
    }

    for (const [service, since] of suspects) {
        if (stored.looping[service]) continue;

        const resourceId =
            containers.find((container) => container.service === service)?.resourceId ??
            owned.get(service);

        if (!resourceId) continue;

        looping[service] = { resourceId, since, lastAt: at };
        crashing.push({ service, resourceId });
    }

    return { next: { restarts, looping }, crashing, recovered };
}

const inspectSchema = v.object({
    Id: v.string(),
    RestartCount: v.optional(v.number(), 0),
    State: v.nullish(v.object({ Status: v.optional(v.string()) })),
});

function containerState(status: string | undefined): SeenContainer["state"] {
    if (status === "running" || status === "restarting") return status;

    return "stopped";
}

type Cluster = Pick<
    typeof clusters.$inferSelect,
    "id" | "kind" | "sidecarUrl" | "sidecarToken" | "sidecarCertificate"
>;

async function uncloudContainers(cluster: Cluster, signal: AbortSignal) {
    if (!hasSidecar(cluster)) return null;

    const uc = ucClient(cluster.sidecarUrl, {
        token: cluster.sidecarToken,
        certificate: cluster.sidecarCertificate,
    });

    const { items } = await unwrap(uc.GET("/api/v1/services", { signal }));

    return items.flatMap(({ name, containers }) =>
        containers.flatMap(({ container }): SeenContainer[] => {
            const parsed = v.safeParse(inspectSchema, container);

            if (!parsed.success) return [];

            const { Id: id, RestartCount: restarts, State } = parsed.output;

            return [{ id, service: name, restarts, state: containerState(State?.Status) }];
        }),
    );
}

async function kubernetesContainers(db: Database, clusterId: string, signal: AbortSignal) {
    const credentials = await kubernetesCredentials(db, clusterId);

    if (!credentials) return null;

    const client = kubernetesClient(credentials);
    let pods = await clusterPods(client, signal);

    // A token limited to some namespaces can't list the whole cluster.
    if (!pods) {
        const owners = await db
            .select({ id: environments.id, namespace: environments.namespace })
            .from(environments)
            .innerJoin(projects, eq(projects.id, environments.projectId))
            .where(eq(projects.clusterId, clusterId));

        const lists = await Promise.all(
            owners.map(({ id, namespace }) =>
                namespacePods(client, environmentNamespace(id, namespace), signal),
            ),
        );

        // Without every one, a service that's missing may just not be readable.
        if (lists.includes(null)) return null;

        pods = lists.flatMap((list) => list ?? []);
    }

    return pods.flatMap(({ metadata, status }): SeenContainer[] => {
        const resourceId = metadata.labels?.[RESOURCE_LABEL];

        if (!resourceId) return [];

        const service = `${resourceId}/${metadata.labels?.[WORKLOAD_LABEL] ?? ""}`;

        return [...(status.initContainerStatuses ?? []), ...status.containerStatuses].map(
            ({ name = "", restartCount = 0, state }) => ({
                id: `${metadata.uid}/${name}`,
                service,
                resourceId,
                restarts: restartCount,
                state: state.running ? "running" : state.waiting ? "restarting" : "stopped",
            }),
        );
    });
}

async function checkCluster(db: Database, id: string, signal: AbortSignal) {
    // Read one by one: a token that can't be decrypted fails its own cluster only.
    const [cluster] = await db
        .select({
            id: clusters.id,
            kind: clusters.kind,
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
            crashLoops: clusters.crashLoops,
        })
        .from(clusters)
        .where(and(eq(clusters.id, id), isNull(clusters.provisioning)));

    if (!cluster) return;

    const kubernetes = cluster.kind === "kubernetes";

    const containers = kubernetes
        ? await kubernetesContainers(db, id, signal)
        : await uncloudContainers(cluster, signal);

    if (!containers) return;

    const stored = cluster.crashLoops;
    const now = Date.now();

    const { next, crashing, recovered } = await nextCrashLoops(
        stored ?? NOTHING,
        containers,
        now,
        kubernetes,
        () => deployedServiceOwners(db, id),
    );

    if (isDeepStrictEqual(next, stored ?? NOTHING)) return;

    // Together, so a failure to queue leaves the change for the next tick.
    await db.transaction(async (tx) => {
        const [saved] = await tx
            .update(clusters)
            .set({ crashLoops: next })
            .where(
                and(
                    eq(clusters.id, id),
                    // Another worker's check may have saved the same change meanwhile.
                    sql`${clusters.crashLoops} is not distinct from ${stored && JSON.stringify(stored)}::jsonb`,
                ),
            )
            .returning({ id: clusters.id });

        if (!saved) return;

        for (const { resourceId } of crashing)
            await queueCrashNotification(tx, id, resourceId, true, new Date(now));

        for (const { resourceId } of recovered)
            // Another of its services may still be at it.
            if (!Object.values(next.looping).some((loop) => loop.resourceId === resourceId))
                await queueCrashNotification(tx, id, resourceId, false, new Date(now));
    });
}

/** Finds services that keep restarting on every cluster, and tells the organization about them. */
export async function watchCrashLoops(db: Database, signal: AbortSignal) {
    const ids = await db.select({ id: clusters.id }).from(clusters);

    await Promise.all(
        ids.map(async ({ id }) => {
            try {
                await checkCluster(
                    db,
                    id,
                    AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
                );
            } catch (error) {
                // One that can't be read says nothing about its services, and must not stop the others.
                signal.throwIfAborted();
                console.error(`Looking for crash loops on cluster ${id} failed:`, error);
            }
        }),
    );
}

/** The resources of `loops` that keep restarting, with when it started. */
export function crashingResources(loops: CrashLoops | null) {
    const since = new Map<string, string>();

    for (const { resourceId, since: at } of Object.values(loops?.looping ?? {})) {
        const known = since.get(resourceId);

        if (!known || at < known) since.set(resourceId, at);
    }

    return since;
}
