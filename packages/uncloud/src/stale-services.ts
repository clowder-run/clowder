import type { Database } from "@clowder/db";
import { sandboxServiceName } from "@clowder/db/sandboxes";
import { formatComposeFile, prefixName, resourceComposePrefix } from "./compose";
import { BACKUP_AGENT_SERVICE } from "./backup-agent";
import { BUILDER_SERVICE } from "./builder";
import { CADDY_SERVICE } from "./caddy";
import type { Service } from "./index";
import { ALLOY_SERVICE, GREPTIME_SERVICE } from "./monitoring-compose";
import * as v from "valibot";

/** Cluster services Clowder runs itself; no resource deploy may ever remove them. */
const RESERVED_SERVICES = [
    "sidecar",
    CADDY_SERVICE,
    GREPTIME_SERVICE,
    ALLOY_SERVICE,
    BACKUP_AGENT_SERVICE,
];

type Builder = { slug: string; settings: unknown };

/**
 * Every service Clowder runs on a cluster itself: the sidecar, ingress, monitoring, and each
 * builder and sandbox. A user resource may never deploy or remove one by name.
 */
export function reservedServices(builders: Builder[], sandboxSlugs: string[]) {
    return new Set([
        ...RESERVED_SERVICES,
        ...builders.map((builder) => prefixName(BUILDER_SERVICE, resourceComposePrefix(builder))),
        // Matched by exact name, so a resource whose own slug starts with `sandbox-` is unaffected.
        ...sandboxSlugs.map(sandboxServiceName),
    ]);
}

type Snapshot = { spec: string | null; prefix: string | null };

/** The deployed service names in a Compose snapshot, prefixed the way that deployment prefixed them. */
export function snapshotServices(snapshot: Snapshot | undefined) {
    if (!snapshot?.spec?.trim()) return [];

    try {
        return formatComposeFile(snapshot.spec, snapshot.prefix || undefined).serviceNames;
    } catch {
        // An unreadable snapshot cannot have been deployed, so it has nothing running.
        return [];
    }
}

/**
 * What a deploy should remove: services this resource ran before (its last snapshot, plus any
 * service still carrying its prefix) that the new Compose no longer has. A name another resource
 * runs, which happens with prefixes turned off, and Clowder's own services are never touched.
 */
export function staleServices(
    previous: Iterable<string>,
    next: Iterable<string>,
    ownedElsewhere: Iterable<string>,
) {
    const keep = new Set([...next, ...ownedElsewhere, ...RESERVED_SERVICES]);

    return [...new Set(previous)].filter((name) => !keep.has(name)).toSorted();
}

// Raw SQL: this package has no drizzle-orm of its own to build queries on @clowder/db tables.

type InternalResource = Builder & { monitoring: boolean; builder: boolean };

/**
 * The reserved services an internal resource runs itself, so may deploy and remove: monitoring
 * its two, a builder its BuildKit, and the cluster's Caddy its own.
 */
export function ownReservedServices(resource: InternalResource) {
    if (resource.monitoring) return [GREPTIME_SERVICE, ALLOY_SERVICE];

    if (resource.builder) return [prefixName(BUILDER_SERVICE, resourceComposePrefix(resource))];

    return [CADDY_SERVICE];
}

/** The reserved services a resource deploys against, less those it runs itself. */
export async function clusterReservedServices(db: Database, clusterId: string, resourceId: string) {
    const {
        rows: [resource],
    } = await db.$client.query<InternalResource & { internal: boolean | null }>(
        `SELECT p.is_internal AS internal, r.slug, r.settings,
                EXISTS (SELECT 1 FROM cluster_monitoring m WHERE m.resource_id = r.id) AS monitoring,
                EXISTS (SELECT 1 FROM builders b WHERE b.resource_id = r.id) AS builder
         FROM resources r JOIN projects p ON p.id = r.project_id
         WHERE r.id = $1`,
        [resourceId],
    );

    const { rows: builders } = await db.$client.query<Builder>(
        `SELECT r.slug, r.settings FROM builders b JOIN resources r ON r.id = b.resource_id
         WHERE b.cluster_id = $1`,
        [clusterId],
    );

    const { rows: sandboxes } = await db.$client.query<{ slug: string }>(
        "SELECT slug FROM sandboxes WHERE cluster_id = $1",
        [clusterId],
    );

    const reserved = reservedServices(
        builders,
        sandboxes.map((sandbox) => sandbox.slug),
    );

    if (resource?.internal) for (const name of ownReservedServices(resource)) reserved.delete(name);

    return reserved;
}

/** The services of a resource's latest successful deployment. */
function deployedServices(row: Snapshot & Builder) {
    return snapshotServices({
        spec: row.spec,
        // Legacy deployments without an inputs row used the resource's prefix setting.
        prefix: row.prefix ?? resourceComposePrefix(row) ?? "",
    });
}

/** The latest successful deployment's snapshot for each resource on a cluster. */
async function latestSnapshots(db: Database, clusterId: string) {
    const { rows } = await db.$client.query<
        Snapshot & {
            resource_id: string;
            slug: string;
            settings: unknown;
            finished_at: Date | null;
        }
    >(
        `SELECT DISTINCT ON (d.resource_id) d.resource_id, d.spec, i.prefix, r.slug, r.settings, d.finished_at
         FROM deployments d
         JOIN resources r ON r.id = d.resource_id
         JOIN projects p ON p.id = r.project_id
         LEFT JOIN resource_deployment_inputs i ON i.deployment_id = d.id
         WHERE p.cluster_id = $1 AND d.name = 'DeployResource' AND d.status = 'ready'
         ORDER BY d.resource_id, d.finished_at DESC NULLS LAST, d.created_at DESC`,
        [clusterId],
    );

    return rows;
}

/** The resource that runs each service on a cluster, by its deployed name. */
export async function deployedServiceOwners(db: Database, clusterId: string) {
    const snapshots = (await latestSnapshots(db, clusterId)).toSorted(
        // Without prefixes a service can move between resources: the last one to deploy it runs it.
        (a, b) => (a.finished_at?.getTime() ?? 0) - (b.finished_at?.getTime() ?? 0),
    );

    return new Map(
        snapshots.flatMap((row) => deployedServices(row).map((name) => [name, row.resource_id])),
    );
}

/**
 * Before a resource deploys: what it ran last time, and what every other resource on the cluster
 * runs, so a rename removes only this resource's old services.
 */
export async function deployedServiceNames(db: Database, clusterId: string, resourceId: string) {
    const snapshots = await latestSnapshots(db, clusterId);

    const own = snapshots.find((row) => row.resource_id === resourceId);

    return {
        // Without its recorded prefix the old names are a guess, and a guess must not delete anything.
        own: own?.prefix === null ? [] : snapshotServices(own),
        others: snapshots.filter((row) => row.resource_id !== resourceId).flatMap(deployedServices),
    };
}

const createdContainer = v.object({ Created: v.pipe(v.string(), v.toDate()) });

/**
 * The services of `running` that failed or cancelled deployments of the resource started since its
 * last successful one. Without a name prefix nothing else marks them as its own, so all their
 * containers have to be from while an attempt ran: another's service by that name is left alone.
 */
export async function attemptedServices(
    db: Database,
    resourceId: string,
    running: readonly Pick<Service, "name" | "containers">[],
) {
    const { rows } = await db.$client.query<Snapshot & { created_at: Date; finished_at: Date }>(
        `SELECT d.spec, i.prefix, d.created_at, d.finished_at
         FROM deployments d
         JOIN resource_deployment_inputs i ON i.deployment_id = d.id
         WHERE d.resource_id = $1 AND d.name = 'DeployResource'
             AND d.status IN ('failed', 'cancelled')
             -- Progress starts as Uncloud starts deploying.
             AND d.progress > 0 AND d.finished_at IS NOT NULL
             AND d.created_at > coalesce((
                 SELECT max(r.created_at) FROM deployments r
                 WHERE r.resource_id = $1 AND r.name = 'DeployResource' AND r.status = 'ready'
             ), '-infinity')`,
        [resourceId],
    );

    const attempts = rows.map((row) => ({ ...row, names: new Set(snapshotServices(row)) }));

    return running.flatMap(({ name, containers }) => {
        const named = attempts.filter(({ names }) => names.has(name));

        const own =
            containers.length > 0 &&
            containers.every(({ container }) => {
                const parsed = v.safeParse(createdContainer, container);

                return (
                    parsed.success &&
                    named.some(
                        (attempt) =>
                            parsed.output.Created >= attempt.created_at &&
                            parsed.output.Created <= attempt.finished_at,
                    )
                );
            });

        return own ? [name] : [];
    });
}
