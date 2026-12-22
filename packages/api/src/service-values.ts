import type { Database } from "@clowder/db";
import { deployments, resourceDeploymentInputs, resources } from "@clowder/db/schema/index";
import { resourceComposePrefix } from "@clowder/uncloud/compose";
import { snapshotServices } from "@clowder/uncloud/stale-services";
import { and, eq, ne, sql } from "drizzle-orm";

import { hasScope, type Access } from "./scopes";
import { canReadSecrets, readsEveryValue } from "./secrets";

/**
 * Tells whether `access` reads the values in a container of an Uncloud service, by the service's
 * name and when Docker created the container.
 *
 * Its values are those of a resource that deployed the service. With prefixes that's one resource;
 * without, several may have, and then only those that were deploying when the container was created
 * can have created it.
 */
export async function serviceReader(
    db: Database,
    access: Access,
    clusterId: string,
    names: string[],
): Promise<(name: string, created: string | null | undefined) => boolean> {
    if (readsEveryValue(access)) return () => true;

    if (!names.length || !hasScope(access.grants, { domain: "resources", action: "secrets" }))
        return () => false;

    // A container created after this isn't from any deployment read here.
    const now = Date.now();
    // Deployments from before inputs were recorded used the prefix their resource still has.
    const prefix = sql`coalesce(${resourceDeploymentInputs.prefix}, ${resources.slug})`;

    // Every deployment counts, but each Compose file is read once.
    const rows = await db
        .select({
            projectId: resources.projectId,
            environmentId: resources.environmentId,
            slug: resources.slug,
            settings: resources.settings,
            prefix: resourceDeploymentInputs.prefix,
            spec: deployments.spec,
            runs: sql<
                { start: number; end: number | null }[]
            >`json_agg(json_build_object('start', extract(epoch from ${deployments.createdAt}) * 1000, 'end', case when ${deployments.status} = 'running' then null else extract(epoch from coalesce(${deployments.finishedAt}, ${deployments.createdAt})) * 1000 end))`,
        })
        .from(deployments)
        .innerJoin(resources, eq(resources.id, deployments.resourceId))
        .leftJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .where(
            and(
                eq(deployments.clusterId, clusterId),
                eq(deployments.name, "DeployResource"),
                ne(deployments.status, "queued"),
                // Most have a prefix of their own, which saves reading them.
                sql`(${resourceDeploymentInputs.prefix} = '' or ${resources.settings} ->> 'prefixNames' = 'false' or exists (
                    select 1 from jsonb_array_elements_text(${JSON.stringify(names)}::jsonb) as service(name)
                    where starts_with(service.name, ${prefix} || '-')
                ))`,
            ),
        )
        .groupBy(resources.id, resourceDeploymentInputs.prefix, deployments.spec);

    const deployed = Map.groupBy(
        rows.flatMap((row) => {
            const used = row.prefix ?? resourceComposePrefix(row) ?? "";

            return snapshotServices({ spec: row.spec, prefix: used }).map((name) => ({
                name,
                prefixed: used !== "",
                readable: canReadSecrets(access, row),
                runs: row.runs.map(({ start, end }) => ({ start, end: end ?? now })),
            }));
        }),
        ({ name }) => name,
    );

    return (name, created) => {
        const deploys = deployed.get(name) ?? [];
        const readable = deploys.filter((deploy) => deploy.readable);

        if (!readable.length) return false;

        const time = Date.parse(created ?? "");

        if (readable.length < deploys.length) {
            const during = deploys.filter(({ runs }) =>
                runs.some(({ start, end }) => start <= time && time <= end),
            );

            return during.length > 0 && during.every((deploy) => deploy.readable);
        }

        // One created since the last known deployment may be from one that was deleted.
        return (
            deploys.every(({ prefixed }) => prefixed) ||
            deploys.some(({ runs }) => runs.some(({ end }) => time <= end))
        );
    };
}
