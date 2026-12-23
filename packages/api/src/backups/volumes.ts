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

import { databaseServerEngine } from "../observability";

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

const composeSchema = v.object({
    services: v.record(
        v.string(),
        v.nullable(
            v.object({
                image: v.optional(v.string(), ""),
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

// Copying the files of a running server gives a backup that may not open again.
const OTHER_SERVERS =
    /(?:^|\/)(?:mongo|redis|valkey|dragonfly|clickhouse(?:-server)?|elasticsearch|opensearch|influxdb|cassandra|cockroach|etcd)(?:[:@]|$)/u;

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
            const { image = "", "x-clowder": options } = services[mount.service] ?? {};
            const engine = parseDatabaseEngine(options?.engine ?? "");

            if (
                engine === "postgresql" ||
                (!engine && databaseServerEngine(image) === "postgres")
            ) {
                kind = "postgres";
                service = prefixName(mount.service, prefix);
            } else if (engine || databaseServerEngine(image) || OTHER_SERVERS.test(image))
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
