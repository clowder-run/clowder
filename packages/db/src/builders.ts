import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Database } from "./index";
import { builders, resources } from "./schema";

/** A cluster's builders, the default one first. Without one marked default, the oldest is. */
export function clusterBuilders(db: Pick<Database, "select">, clusterId: string) {
    return db
        .select({
            id: builders.resourceId,
            name: resources.name,
            slug: resources.slug,
            settings: resources.settings,
            projectId: resources.projectId,
            /** The Compose file it last deployed with. */
            spec: resources.spec,
            draftSpec: resources.draftSpec,
            machine: builders.machine,
            runtime: builders.runtime,
            cacheGb: builders.cacheGb,
        })
        .from(builders)
        .innerJoin(resources, eq(resources.id, builders.resourceId))
        .where(eq(builders.clusterId, clusterId))
        .orderBy(desc(builders.isDefault), asc(resources.createdAt), asc(resources.id));
}

/** The builder a resource's images are built on: the one it picked, else the cluster's default. */
export async function resourceBuilder(
    db: Pick<Database, "select">,
    clusterId: string,
    resourceId: string,
) {
    const [chosen] = await db
        .select({ id: builders.resourceId })
        .from(resources)
        .innerJoin(
            builders,
            and(
                eq(builders.clusterId, clusterId),
                sql`${builders.resourceId}::text = ${resources.settings}->>'builderId'`,
            ),
        )
        .where(eq(resources.id, resourceId));

    const available = await clusterBuilders(db, clusterId);

    return available.find((builder) => builder.id === chosen?.id) ?? available[0] ?? null;
}
