import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import {
    clusters,
    type CrashLoops,
    environments,
    projects,
    resolvedProblems,
    resources,
} from "@clowder/db/schema/index";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { clusterPods, namespacePods } from "@clowder/kubernetes/inventory";
import {
    environmentNamespace,
    RESOURCE_LABEL,
    WORKLOAD_LABEL,
} from "@clowder/kubernetes/manifests";
import type { Pod } from "@clowder/kubernetes/pods";
import { hasSidecar, ucClient, unwrap } from "@clowder/uncloud";
import { deployedServiceOwners } from "@clowder/uncloud/stale-services";
import { and, eq, isNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { queueCrashNotification } from "./notifications/send";

// Beside the health check, which needs most of the job's minute.
const CHECK_TIMEOUT_MS = 10_000;

// Seen restarting in this many checks within the window. A count wouldn't do: after a reboot, an app
// that starts before its database restarts a few times within seconds, then runs fine.
const LOOP_CHECKS = 3;

const WINDOW_MS = 15 * 60_000;

// Far longer than a message is retried.
const REMEMBERED_MS = 24 * 60 * 60_000;

/** A container as one check sees it. */
export type SeenContainer = {
    id: string;
    service: string;
    restarts: number;
    state: "running" | "restarting" | "stopped";
};

/** A resource that started to crash loop, or stopped. `at` stays the same when a check is repeated. */
type Change = { resourceId: string; crashing: boolean; at: string };

export const NO_CRASH_LOOPS: CrashLoops = { restarts: {}, looping: {}, changed: {} };

const loopsOf = ({ looping }: Pick<CrashLoops, "looping">, resourceId: string) =>
    Object.values(looping).some((loop) => loop.resourceId === resourceId);

/** `stored` with what a check saw, and what that changes for resources. */
export async function nextCrashLoops(
    stored: CrashLoops,
    containers: SeenContainer[],
    now: number,
    /** Whether `containers` is all of them: Uncloud leaves out those on machines that are down. */
    complete: boolean,
    /** The resource that runs each of these services; none for one Clowder didn't deploy. */
    owners: (services: string[]) => Promise<ReadonlyMap<string, string>>,
) {
    const at = new Date(now).toISOString();
    const recent = (time: string) => now - Date.parse(time) < WINDOW_MS;
    const services = Map.groupBy(containers, ({ service }) => service);
    const restarts: CrashLoops["restarts"] = {};
    const looping: CrashLoops["looping"] = {};
    const suspects = new Map<string, string>();

    for (const [service, own] of services) {
        // Stopped by someone: what it did before doesn't matter anymore.
        const isStopped = own.every(({ state }) => state === "stopped");
        let isRestarting = own.some(({ state }) => state === "restarting");

        for (const { id, restarts: count } of own) {
            const before = stored.restarts[id];
            // One seen for the first time may have restarted long ago.
            const rose = before !== undefined && count > before.count;

            const seen =
                before && count >= before.count && !isStopped
                    ? [...before.seen.filter(recent), ...(rose ? [at] : [])]
                    : [];

            restarts[id] = { count, seen };
            isRestarting ||= rose;

            if (seen.length >= LOOP_CHECKS) suspects.set(service, seen[0]!);
        }

        const loop = stored.looping[service];

        if (!loop || isStopped) continue;

        // Only time it was seen running counts, with every machine there to be asked.
        // shortcut: a machine that stays down holds up every recovery on its cluster, until it's removed.
        const calmSince = isRestarting || !complete ? null : (loop.calmSince ?? at);

        if (calmSince === null || recent(calmSince))
            looping[service] = { ...loop, calmSince, goneSince: null };
    }

    for (const [service, loop] of Object.entries(stored.looping)) {
        if (services.has(service)) continue;

        // Its machine may be down, which says nothing about it. Else it was removed, unless listing its
        // containers failed, which the sidecar doesn't tell: that's over soon.
        const goneSince = complete ? (loop.goneSince ?? at) : null;

        if (goneSince === null || recent(goneSince))
            looping[service] = { ...loop, calmSince: null, goneSince };
    }

    const unknown = [...suspects.keys()].filter((service) => !stored.looping[service]);
    // It may parse every resource's Compose file, so only when there is one to look up.
    // shortcut: a loop Clowder didn't deploy is looked up every minute, remember those if it shows.
    const owned = unknown.length ? await owners(unknown) : new Map<string, string>();

    for (const service of unknown) {
        const resourceId = owned.get(service);

        if (resourceId)
            looping[service] = {
                resourceId,
                since: suspects.get(service)!,
                calmSince: null,
                goneSince: null,
            };
    }

    // A resource's first loop may end before its others, which then keep when it started.
    const first = crashingResources(stored);

    for (const [service, loop] of Object.entries(looping)) {
        const since = first.get(loop.resourceId);

        if (since && since < loop.since) looping[service] = { ...loop, since };
    }

    const changed = Object.fromEntries(
        Object.entries(stored.changed).filter(([, time]) => now - Date.parse(time) < REMEMBERED_MS),
    );

    const changes: Change[] = [];
    // One of several services that loop is one problem.
    const loops = [...Object.values(stored.looping), ...Object.values(looping)];

    for (const resourceId of new Set(loops.map((loop) => loop.resourceId))) {
        const crashing = loopsOf({ looping }, resourceId);

        if (crashing === loopsOf(stored, resourceId)) continue;

        if (crashing) {
            const since = Object.values(looping)
                .flatMap((loop) => (loop.resourceId === resourceId ? [loop.since] : []))
                .toSorted()[0]!;

            // Not from before the resource's last change, or it would look outdated on delivery.
            const start = [since, stored.changed[resourceId] ?? ""].toSorted()[1]!;

            changes.push({ resourceId, crashing, at: start });
            changed[resourceId] = start;
            continue;
        }

        // The last of its services to calm down. One that was stopped or removed ends it silently.
        const calm = Object.entries(stored.looping).flatMap(([service, loop]) =>
            loop.resourceId === resourceId && loop.calmSince && isRunning(services.get(service))
                ? [loop.calmSince]
                : [],
        );

        if (calm.length) changes.push({ resourceId, crashing, at: calm.toSorted().at(-1)! });

        changed[resourceId] = calm.toSorted().at(-1) ?? at;
    }

    return { next: { restarts, looping, changed }, changes };
}

const isRunning = (containers: SeenContainer[] = []) =>
    containers.some(({ state }) => state === "running");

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

    const [services, machines] = await Promise.all([
        unwrap(uc.GET("/api/v1/services", { signal })),
        unwrap(uc.GET("/api/v1/machines", { signal })),
    ]);

    return {
        complete: machines.items.every(({ state }) => state === "Up"),
        containers: services.items.flatMap(({ name, containers }) =>
            containers.flatMap(({ container }): SeenContainer[] => {
                const parsed = v.safeParse(inspectSchema, container);

                if (!parsed.success) return [];

                const { Id: id, RestartCount: restarts, State } = parsed.output;

                return [{ id, service: name, restarts, state: containerState(State?.Status) }];
            }),
        ),
    };
}

type PodContainer = Pod["status"]["containerStatuses"][number];

/** What Kubernetes will do with a container: one that ended is started again, unless the pod is done. */
export function podContainerState(
    pod: Pod,
    { state }: PodContainer,
    init: boolean,
): SeenContainer["state"] {
    if (pod.status.phase === "Succeeded" || pod.status.phase === "Failed") return "stopped";

    // A pod on a node that's gone is stuck being deleted, with the state it had.
    if (pod.metadata.deletionTimestamp) return "restarting";

    return state.running || (init && state.terminated?.exitCode === 0) ? "running" : "restarting";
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

    const containers = pods.flatMap((pod): SeenContainer[] => {
        const { labels, uid } = pod.metadata;
        const { containerStatuses, initContainerStatuses = [] } = pod.status;
        const resourceId = labels?.[RESOURCE_LABEL];

        if (!resourceId) return [];

        const seen = (init: boolean) => (status: PodContainer) => ({
            id: `${uid}/${status.name}`,
            service: `${resourceId}/${labels?.[WORKLOAD_LABEL] ?? ""}`,
            restarts: status.restartCount ?? 0,
            state: podContainerState(pod, status, init),
        });

        return [...initContainerStatuses.map(seen(true)), ...containerStatuses.map(seen(false))];
    });

    // The API server lists every pod, whatever its node is doing.
    return { complete: true, containers };
}

/** The resources that workloads are labelled with. Anyone can write a label, so only ones on this cluster. */
async function labelledOwners(db: Database, clusterId: string, services: string[]) {
    const ids = services.map((service) => service.split("/", 1)[0]!);

    const { rows } = await db.$client.query<{ id: string }>(
        `SELECT r.id FROM resources r JOIN projects p ON p.id = r.project_id
         WHERE p.cluster_id = $1 AND r.id::text = ANY($2::text[])`,
        [clusterId, ids],
    );

    const known = new Set(rows.map(({ id }) => id));

    return new Map(
        services.flatMap((service, index) =>
            known.has(ids[index]!) ? [[service, ids[index]!] as const] : [],
        ),
    );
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

    const seen = kubernetes
        ? await kubernetesContainers(db, id, signal)
        : await uncloudContainers(cluster, signal);

    if (!seen) return;

    const stored = cluster.crashLoops;

    const { next, changes } = await nextCrashLoops(
        stored ?? NO_CRASH_LOOPS,
        seen.containers,
        Date.now(),
        seen.complete,
        (services) =>
            kubernetes ? labelledOwners(db, id, services) : deployedServiceOwners(db, id),
    );

    if (isDeepStrictEqual(next, stored ?? NO_CRASH_LOOPS)) return;

    signal.throwIfAborted();

    // Together, so a failure to queue leaves the change for the next tick.
    await db.transaction(async (tx) => {
        // The job's minute isn't for waiting on someone else's change to the cluster.
        await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);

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

        const started = crashingResources(stored);

        for (const { resourceId, crashing, at } of changes) {
            const since = started.get(resourceId);

            // Selected, so one whose resource was deleted meanwhile adds nothing.
            if (!crashing && since)
                await tx.execute(sql`
                    insert into ${resolvedProblems} (id, cluster_id, resource_id, started_at, resolved_at)
                    select ${randomUUID()}::uuid, ${id}::uuid, id, ${since}::timestamptz, ${at}::timestamptz
                    from ${resources} where id = ${resourceId}
                `);

            await queueCrashNotification(tx, id, resourceId, crashing, at);
        }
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
