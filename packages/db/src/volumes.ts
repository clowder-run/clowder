import { and, eq, inArray } from "drizzle-orm";
import { deleteEmptyGroups } from "./groups";
import type { Database } from "./index";
import { resources, volumes } from "./schema";

type Transaction = Pick<Database, "insert" | "update">;

/** Puts a volume nothing uses on the canvas as a card of its own, where its owner's card was. */
export async function addVolumeCard(
    tx: Transaction,
    projectId: string,
    groupId: string | null,
    volumeId: string,
    name: string,
) {
    const resourceId = crypto.randomUUID();

    await tx.insert(resources).values({ id: resourceId, name, type: "volume", projectId, groupId });
    await tx.update(volumes).set({ resourceId }).where(eq(volumes.id, volumeId));
}

/**
 * Tracks PersistentVolumeClaims a resource left in `namespace` (it was deleted, or its manifests
 * dropped them) as volume cards in its project, named `<namespace>/<claim>` so they can't clash
 * with a Docker volume. A claim that already has a card keeps it.
 */
export async function keepClaims(
    tx: Transaction,
    clusterId: string,
    projectId: string,
    groupId: string | null,
    namespace: string,
    claims: string[],
) {
    for (const claim of claims) {
        const [volume] = await tx
            .insert(volumes)
            .values({ id: crypto.randomUUID(), clusterId, name: `${namespace}/${claim}` })
            .onConflictDoNothing()
            .returning({ id: volumes.id });

        if (volume) await addVolumeCard(tx, projectId, groupId, volume.id, claim);
    }
}

/** Forgets the cards of claims a resource's manifests define again; the claims stay on the cluster. */
export async function dropClaimCards(
    tx: Pick<Database, "delete" | "select">,
    clusterId: string,
    projectId: string,
    namespace: string,
    claims: string[],
) {
    if (!claims.length) return;

    const dropped = await tx
        .delete(volumes)
        .where(
            and(
                eq(volumes.clusterId, clusterId),
                inArray(
                    volumes.name,
                    claims.map((claim) => `${namespace}/${claim}`),
                ),
            ),
        )
        .returning({ resourceId: volumes.resourceId });

    const cards = dropped.flatMap((volume) => (volume.resourceId ? [volume.resourceId] : []));

    if (!cards.length) return;

    await tx.delete(resources).where(inArray(resources.id, cards));
    await deleteEmptyGroups(tx, [projectId]);
}
