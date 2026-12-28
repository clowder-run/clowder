import type { Database } from "@clowder/db";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import { VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import {
    type BackupKind,
    deployments,
    environments,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import {
    interpolateCompose,
    prefixName,
    resourceComposePrefix,
    resourceEnv,
} from "@clowder/uncloud/compose";
import { volumeMounts } from "@clowder/uncloud/compose-volumes";
import { parseDatabaseEngine } from "@clowder/uncloud/database-engines";
import { previewCompose } from "@clowder/uncloud/preview";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";
import YAML from "yaml";

import { composeResourceTypes } from "../databases";

type Resource = Pick<typeof resources.$inferSelect, "slug" | "settings" | "spec">;

/** What a resource's running deployment was made with, whatever was edited since. */
export type Deployed = { env: string | null; prefix: string };

export async function deployedInputs(db: Pick<Database, "select">, ids: string[]) {
    // One index lookup per resource: `distinct on` would read every deployment it ever had.
    const latest = db
        .select({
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
                eq(deployments.name, "DeployResource"),
                eq(deployments.status, "ready"),
                eq(deployments.resourceId, resources.id),
            ),
        )
        .orderBy(...liveDeploymentFirst)
        .limit(1)
        .as("latest");

    const rows = await db
        .select({ resourceId: resources.id, env: latest.env, prefix: latest.prefix })
        .from(resources)
        .innerJoinLateral(latest, sql`true`)
        .where(inArray(resources.id, ids));

    return new Map<string | null, Deployed>(rows.map((row) => [row.resourceId, row]));
}

export type BackupVolume = {
    /** Its name in the Compose file, and on the machine. */
    name: string;
    dockerVolume: string;
    kind: BackupKind;
    /** The Uncloud service of the database that keeps its data in it. */
    service: string | null;
    /** Why it can't be backed up; null when it can. */
    unsupported: string | null;
};

const environmentSchema = v.fallback(
    v.optional(v.union([v.array(v.string()), v.object({ PGDATA: v.optional(v.string()) })])),
    undefined,
);

const commandSchema = v.fallback(
    v.pipe(
        v.nullish(v.union([v.string(), v.array(v.string())]), ""),
        v.transform((command) => [command].flat().join(" ")),
    ),
    "",
);

type Environment = v.InferOutput<typeof environmentSchema>;

const composeSchema = v.object({
    services: v.record(
        v.string(),
        v.nullable(
            v.object({
                image: v.optional(v.string(), ""),
                environment: environmentSchema,
                command: commandSchema,
                "x-clowder": v.nullish(v.object({ engine: v.optional(v.string(), "") })),
            }),
        ),
    ),
    volumes: v.nullish(
        v.record(
            v.string(),
            v.nullish(v.object({ external: v.optional(v.any()), name: v.optional(v.string()) })),
        ),
    ),
});

const POSTGRES = /postgres|postgis|timescale|pgvector|paradedb/u;

const MYSQL = /mysql|mariadb/u;

// Copying the files of a running server gives a backup that may not open again.
const OTHER_SERVERS =
    /mysql|mariadb|percona|mongo|redis|valkey|dragonfly|clickhouse|elasticsearch|opensearch|influxdb|cassandra|cockroach|etcd/u;

/** Whether a Postgres service keeps its data at `target`, rather than dumps or scripts. */
function holdsPostgres(target: string, environment: Environment, command: string) {
    // The container gets its options without the quotes, and the last of each counts.
    const options = command.replaceAll(/["']/gu, "");
    const last = (option: RegExp) => [...options.matchAll(option)].at(-1)?.[1];
    // It wins over -D, which then only says where the configuration is.
    const data = last(/data[_-]directory\s*=\s*(\S+)/gu);
    const directory = last(/(?:^|\s)-D\s*(\S+)/gu);

    const pgdata =
        data ??
        directory ??
        (Array.isArray(environment)
            ? environment.find((entry) => entry.startsWith("PGDATA="))?.slice("PGDATA=".length)
            : environment?.PGDATA);

    if (pgdata && `${pgdata}/`.startsWith(`${target}/`)) return true;

    // The configuration in -D may point back at the usual place.
    return (
        (!pgdata || (!data && directory !== undefined)) &&
        /^\/(?:var\/lib\/postgresql|home\/postgres|bitnami)(?:\/|$)/u.test(target)
    );
}

/** Whether a MySQL or MariaDB keeps its data at `target`, as the official images do. */
function holdsMySQL(target: string, command: string) {
    const data = [...command.replaceAll(/["']/gu, "").matchAll(/--datadir[=\s]+(\S+)/gu)].at(
        -1,
    )?.[1];

    return `${data ?? "/var/lib/mysql"}/`.startsWith(`${target}/`);
}

/**
 * The named volumes a resource's deployed Compose uses, and how each is backed up: a volume of
 * a database server through that server, any other by its files.
 */
export function backupVolumes(
    resource: Resource,
    preview: boolean,
    deployed?: Deployed,
): BackupVolume[] {
    if (!resource.spec?.trim()) return [];

    const prefix = deployed ? deployed.prefix || undefined : resourceComposePrefix(resource);
    let compose: string;

    try {
        // Resolved like a deploy, so `${DB_VOLUME:-db}:/data` is `db`. The domain never names one.
        compose = interpolateCompose(
            preview ? previewCompose(resource.spec) : resource.spec,
            deployed?.env ?? resourceEnv(resource),
            prefix,
            "clowder-domain.invalid",
        );
    } catch {
        return [];
    }

    const parsed = v.safeParse(composeSchema, YAML.parse(compose, { merge: true }));

    if (!parsed.success) return [];

    const { services, volumes } = parsed.output;

    return [...Map.groupBy(volumeMounts(compose), ({ volume }) => volume)].map(([name, mounts]) => {
        const declared = volumes?.[name];
        let kind: BackupKind = "volume";
        let service: string | null = null;

        // Nothing resolves references here, and a name built from one is another resource's volume.
        let unsupported =
            declared?.name && declared.name.search(VARIABLE_REFERENCE) !== -1
                ? "This volume belongs to another resource. Back it up from there."
                : null;

        for (const mount of mounts) {
            const owner = services[mount.service];
            const target = mount.target.replace(/\/+$/u, "");
            const image = owner?.image ?? "";
            const engine = parseDatabaseEngine(owner?.["x-clowder"]?.engine ?? "");

            if (engine === "postgresql" || (!engine && POSTGRES.test(image))) {
                if (!holdsPostgres(target, owner?.environment, owner?.command ?? "")) continue;

                kind = "postgres";
                service = prefixName(mount.service, prefix);
            } else if (
                (engine === "mariadb" || engine === "mysql" || (!engine && MYSQL.test(image))) &&
                holdsMySQL(target, owner?.command ?? "")
            ) {
                kind = "mysql";
                service = prefixName(mount.service, prefix);
            } else if (engine || OTHER_SERVERS.test(image))
                unsupported = "Backups don't support this database yet.";
        }

        return {
            name,
            // A deploy prefixes an external volume without a name too.
            dockerVolume: declared?.name ?? prefixName(name, prefix),
            kind,
            service,
            unsupported,
        };
    });
}

/**
 * Marks volumes whose files another resource's database server keeps, since copying those isn't a
 * backup either. Resources share a volume by its name on the machine.
 */
export async function refuseShared(
    db: Pick<Database, "select" | "selectDistinctOn">,
    clusterId: string,
    found: Map<string, BackupVolume[]>,
) {
    const copied = [...found.values()]
        .flat()
        .filter(({ kind, unsupported }) => kind === "volume" && !unsupported);

    if (!copied.length) return found;

    const names = copied.map(({ dockerVolume }) => dockerVolume);

    const rows = await db
        .select({
            resource: resources,
            preview: sql<boolean>`${environments.pullRequest} is not null`,
        })
        .from(resources)
        .innerJoin(projects, eq(projects.id, resources.projectId))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .where(
            and(
                eq(projects.clusterId, clusterId),
                inArray(resources.type, composeResourceTypes),
                // Only these can name another resource's volume; parsing every file is slow.
                sql`(${resources.spec} ~ ${`(external|name)["']?\\s*:`} or exists (
                    select 1 from unnest(${sql.param(names)}::text[]) as name
                    where position(name in ${resources.spec}) > 0
                        -- A resource's own volumes are only prefixed when it's deployed.
                        or starts_with(name, ${resources.slug} || '-')
                ))`,
            ),
        );

    const deployed = await deployedInputs(
        db,
        rows.map(({ resource }) => resource.id),
    );

    const servers = Map.groupBy(
        rows.flatMap(({ resource, preview }) =>
            backupVolumes(resource, preview, deployed.get(resource.id)).flatMap((volume) =>
                volume.kind !== "volume" || volume.unsupported
                    ? [{ ...volume, resourceId: resource.id }]
                    : [],
            ),
        ),
        ({ dockerVolume }) => dockerVolume,
    );

    return new Map(
        [...found].map(([resourceId, volumes]) => [
            resourceId,
            volumes.map((volume) =>
                volume.kind === "volume" &&
                !volume.unsupported &&
                servers
                    .get(volume.dockerVolume)
                    ?.some(
                        (server) => server.resourceId !== resourceId || server.name !== volume.name,
                    )
                    ? {
                          ...volume,
                          unsupported:
                              "Another database keeps its data in this volume. Back it up from there.",
                      }
                    : volume,
            ),
        ]),
    );
}
