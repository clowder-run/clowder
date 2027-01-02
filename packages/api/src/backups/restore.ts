import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import {
    type BackupSource,
    backupRestores,
    type backupRuns,
    type backups,
    resources,
    volumes,
} from "@clowder/db/schema/index";
import { addVolumeCard } from "@clowder/db/volumes";
import { unwrap, type UcClient } from "@clowder/uncloud";
import type { BackupStatus } from "@clowder/uncloud/backup-agent";
import { expandAliases, interpolateCompose, resourceEnv } from "@clowder/uncloud/compose";
import { parseComposeDocument } from "@clowder/uncloud/compose-document";
import { bounded } from "@clowder/uncloud/initialize-cluster";
import { previewCompose } from "@clowder/uncloud/preview";
import { queueResourceDeployment } from "@clowder/workflows/runtime";
import { eq } from "drizzle-orm";
import * as v from "valibot";
import { isMap, isScalar, isSeq, type YAMLMap } from "yaml";

import { insertResourceDeployment } from "../resources/deployment";
import { backupVolumes } from "./volumes";

export type Backup = typeof backups.$inferSelect;

/** What a restored database is created from: its resource as it was last backed up. */
export const backupResource = v.object({
    icon: v.nullable(v.string()),
    type: v.string(),
    settings: v.nullable(v.looseObject({})),
    spec: v.string(),
});

type RestoredDatabase = v.InferOutput<typeof backupResource>;

type Restoring = {
    restore: typeof backupRestores.$inferSelect;
    backup: Backup;
    run?: typeof backupRuns.$inferSelect | null;
};

/**
 * What a restored database deploys: its own service alone, on the server version its data is from, and
 * nothing it could change of the original's. Throws when it isn't clear which service that is.
 */
function restoredDatabase(
    original: RestoredDatabase,
    volume: string,
    source: BackupSource | null | undefined,
): RestoredDatabase {
    const { settings } = original;
    const spec = previewCompose(original.spec);
    const doc = parseComposeDocument(spec);
    const env = resourceEnv({ settings });
    const expanded = expandAliases(doc);
    const services = doc.get("services", true);

    const found = backupVolumes({ slug: "", settings, spec }, false, { env, prefix: "" }).find(
        (item) => item.name === volume,
    );

    const name = found?.service;

    if (!name || !expanded || !isMap(services))
        throw new Error(`its Compose file has no database with its data in "${volume}".`);

    const database = services.get(name, true);

    if (!isMap(database)) throw new Error(`its Compose file has no service "${name}".`);

    // Being the only service would hand it every Variable, such as another one's PGDATA.
    if (services.items.length > 1) database.setIn(["x-clowder", "variables"], false);

    // The others would run a second time, on the original's volumes and accounts.
    services.items = services.items.filter(({ value }) => value === database);

    for (const key of ["depends_on", "links"]) database.delete(key);

    // A tag like `latest` may be a newer version by now.
    if (source && !database.has("build")) database.set("image", source.image);

    if (source && found.kind === "postgres") setDataDirectory(database, source.data);

    const mounts = database.get("volumes", true);

    const resolved = parseComposeDocument(
        interpolateCompose(spec, env, undefined, "clowder-domain.invalid"),
    );

    // Files of the machine are the original's too, such as its configuration.
    if (isSeq(mounts))
        for (const [index, mount] of mounts.items.entries())
            if (isMap(mount) && mount.get("type") === "bind") mount.set("read_only", true);
            else if (
                isScalar(mount) &&
                /^[/.~]/u.test(String(resolved.getIn(["services", name, "volumes", index])))
            )
                mount.value = readOnly(String(mount.value));

    const declared = doc.get("volumes", true);

    // Previews share external volumes, and a driver's options may name a place too. This would be
    // a second server on the original's files.
    if (isMap(declared))
        for (const { value } of declared.items)
            if (isMap(value))
                for (const key of ["external", "name", "driver", "driver_opts"]) value.delete(key);

    return { ...original, spec: doc.toString() };
}

/** Points Postgres at its restored files. Anywhere else, it would start an empty database. */
function setDataDirectory(service: YAMLMap, data: string) {
    const value = data.replaceAll("$", "$$$$");
    const environment = service.get("environment", true);

    if (isSeq(environment)) {
        environment.items = environment.items.filter(
            (item) => !/^PGDATA(?:=|$)/u.test(String(isScalar(item) ? item.value : item)),
        );
        environment.add(`PGDATA=${value}`);

        return;
    }

    if (!isMap(environment)) service.delete("environment");

    service.setIn(["environment", "PGDATA"], value);
}

/** `./conf:/etc/conf:z` as `./conf:/etc/conf:z,ro`, where `${VAR:-default}` is one piece. */
function readOnly(mount: string) {
    const [source, target, options = ""] =
        mount.match(/(?:\$\{(?:[^{}]|\{[^{}]*\})*\}|[^:])+/gu) ?? [];

    if (!target) return mount;

    const kept = options.split(",").filter((option) => option && !["rw", "ro"].includes(option));

    return `${source}:${target}:${[...kept, "ro"].join(",")}`;
}

/** Turns the filled volume into a volume card or, with a database in it, a deployed one. */
export async function finishRestore(
    db: Database,
    uc: UcClient,
    { restore, backup, run }: Restoring,
    state: BackupStatus["restores"][string],
    signal: AbortSignal,
) {
    const finishedAt = state.finishedAt ?? new Date();

    if (state.status === "failed") {
        // Half a restore helps nobody. Unless its agent found the volume empty, what's in it may
        // be someone else's.
        if (state.checked)
            await unwrap(
                uc.DELETE("/api/v1/machines/{machine}/volumes/{volume}", {
                    params: { path: { machine: restore.machine, volume: restore.dockerVolume } },
                    signal: bounded(signal, 30_000),
                }),
            ).catch(() => {});
        await db
            .update(backupRestores)
            .set({ status: "failed", error: state.error ?? "The restore failed.", finishedAt })
            .where(eq(backupRestores.id, restore.id));

        return;
    }

    const { projectId, environmentId } = restore;

    // An external one has no place on a canvas: its volume is all there is to restore.
    if (!projectId || !environmentId) {
        await db
            .update(backupRestores)
            .set({ status: "completed", finishedAt })
            .where(eq(backupRestores.id, restore.id));

        return;
    }

    let original: RestoredDatabase | null = null;
    let problem: string | null = null;

    if (backup.kind !== "volume")
        try {
            // As it was when the backup was made: a newer version may not open its files.
            original = restoredDatabase(
                v.parse(backupResource, JSON.parse(run?.resource ?? backup.resource)),
                backup.volume,
                run?.source,
            );
        } catch (error) {
            // Trying again would fail the same way, and its data is back.
            problem = `Only its volume was restored, without a database on it: ${error instanceof Error ? error.message : "unknown error"}`;
        }

    if (!original) {
        await db.transaction(async (tx) => {
            const volumeId = randomUUID();

            await tx.insert(volumes).values({
                id: volumeId,
                clusterId: backup.clusterId,
                name: restore.dockerVolume,
                machine: restore.machine,
            });
            await addVolumeCard(
                tx,
                { projectId, environmentId, groupId: null },
                volumeId,
                restore.name,
            );

            const [card] = await tx
                .select({ resourceId: volumes.resourceId })
                .from(volumes)
                .where(eq(volumes.id, volumeId));

            await tx
                .update(backupRestores)
                .set({
                    status: "completed",
                    finishedAt,
                    resourceId: card?.resourceId,
                    error: problem,
                })
                .where(eq(backupRestores.id, restore.id));
        });

        return;
    }

    const { icon, type, spec, settings } = original;

    const resource = await db.transaction(async (tx) => {
        const [created] = await tx
            .insert(resources)
            .values({
                id: randomUUID(),
                name: restore.name,
                slug: restore.slug,
                icon,
                type,
                draftSpec: spec,
                // Its volume was restored under the prefixed name.
                settings: { ...settings, prefixNames: true },
                projectId,
                environmentId,
            })
            .returning();

        await tx
            .update(backupRestores)
            .set({ status: "completed", finishedAt, resourceId: created?.id })
            .where(eq(backupRestores.id, restore.id));

        return created;
    });

    if (!resource) return;

    try {
        const deploymentId = await db.transaction((tx) =>
            insertResourceDeployment(tx, resource, backup.clusterId, false, {
                source: "docker",
                trigger: "manual",
            }),
        );

        // The deployment row is the outbox if the queue is unavailable.
        await queueResourceDeployment(deploymentId).catch(() => {});
    } catch (error) {
        if (!(error instanceof ORPCError)) throw error;

        // Its data is back, so it stays on the canvas for the user to fix and deploy.
        await db
            .update(backupRestores)
            .set({ error: `Restored, but not deployed: ${error.message}` })
            .where(eq(backupRestores.id, restore.id));
    }
}
