import type { BackupKind, resources } from "@clowder/db/schema/index";
import {
    interpolateCompose,
    prefixName,
    resourceComposePrefix,
    resourceEnv,
} from "@clowder/uncloud/compose";
import { volumeMounts } from "@clowder/uncloud/compose-volumes";
import { parseDatabaseEngine } from "@clowder/uncloud/database-engines";
import { previewCompose } from "@clowder/uncloud/preview";
import * as v from "valibot";
import YAML from "yaml";

type Resource = Pick<typeof resources.$inferSelect, "slug" | "settings" | "spec">;

export type BackupVolume = {
    /** Its name in the Compose file, and on the machine. */
    name: string;
    dockerVolume: string;
    kind: BackupKind;
    /** The Uncloud service of the Postgres that keeps its data in it. */
    service: string | null;
    /** Why it can't be backed up; null when it can. */
    unsupported: string | null;
};

const environmentSchema = v.fallback(
    v.optional(v.union([v.array(v.string()), v.object({ PGDATA: v.optional(v.string()) })])),
    undefined,
);

type Environment = v.InferOutput<typeof environmentSchema>;

const composeSchema = v.object({
    services: v.record(
        v.string(),
        v.nullable(
            v.object({
                image: v.optional(v.string(), ""),
                environment: environmentSchema,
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

// Copying the files of a running server gives a backup that may not open again.
const OTHER_SERVERS =
    /mysql|mariadb|percona|mongo|redis|valkey|dragonfly|clickhouse|elasticsearch|opensearch|influxdb|cassandra|cockroach|etcd/u;

/** Whether a Postgres service keeps its data at `target`, rather than dumps or scripts. */
function holdsPostgres(target: string, environment: Environment) {
    const pgdata = Array.isArray(environment)
        ? environment.find((entry) => entry.startsWith("PGDATA="))?.slice("PGDATA=".length)
        : environment?.PGDATA;

    return pgdata
        ? `${pgdata}/`.startsWith(`${target}/`)
        : /^\/(?:var\/lib\/postgresql|home\/postgres|bitnami)(?:\/|$)/u.test(target);
}

/**
 * The named volumes a resource's deployed Compose uses, and how each is backed up: a volume of
 * a database server through that server, any other by its files.
 */
export function backupVolumes(resource: Resource, preview: boolean): BackupVolume[] {
    if (!resource.spec?.trim()) return [];

    const prefix = resourceComposePrefix(resource);
    let compose: string;

    try {
        // Resolved like a deploy, so `${DB_VOLUME:-db}:/data` is `db`. The domain never names one.
        compose = interpolateCompose(
            preview ? previewCompose(resource.spec) : resource.spec,
            resourceEnv(resource),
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
        let unsupported: string | null = null;

        for (const mount of mounts) {
            const owner = services[mount.service];
            const image = owner?.image ?? "";
            const engine = parseDatabaseEngine(owner?.["x-clowder"]?.engine ?? "");

            if (engine === "postgresql" || (!engine && POSTGRES.test(image))) {
                if (!holdsPostgres(mount.target, owner?.environment)) continue;

                kind = "postgres";
                service = prefixName(mount.service, prefix);
            } else if (engine || OTHER_SERVERS.test(image))
                unsupported = "Backups don't support this database yet.";
        }

        return {
            name,
            dockerVolume: declared?.name ?? (declared?.external ? name : prefixName(name, prefix)),
            kind,
            service,
            unsupported,
        };
    });
}
