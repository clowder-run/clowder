import type { Database } from "@clowder/db";
import {
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { snapshotServices } from "@clowder/uncloud/stale-services";
import { and, desc, eq, ne, sql } from "drizzle-orm";

import { hasScope, type Access } from "./scopes";
import { canReadSecrets, readsEveryValue } from "./secrets";

/**
 * Tells whether `access` reads the values in a container of an Uncloud service, by the service's
 * name and when Docker created the container.
 *
 * A name with a prefix says whose it is. One without may be several resources', so the container
 * has to match a deployment: one that succeeded after it was created left it running, so it has
 * that deployment's values, and one that failed or still runs may have created it.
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
    const { prefix } = resourceDeploymentInputs;
    const specHash = sql`md5(${deployments.spec})`;

    const [owners, unprefixed] = await Promise.all([
        db
            .select({
                slug: resources.slug,
                projectId: resources.projectId,
                environmentId: resources.environmentId,
            })
            .from(resources)
            .innerJoin(projects, eq(projects.id, resources.projectId))
            .where(
                and(
                    eq(projects.clusterId, clusterId),
                    sql`exists (
                        select 1 from jsonb_array_elements_text(${JSON.stringify(names)}::jsonb) as service(name)
                        where starts_with(service.name, ${resources.slug} || '-')
                    )`,
                ),
            ),
        db
            .selectDistinctOn([deployments.resourceId, deployments.status, prefix, specHash], {
                projectId: resources.projectId,
                environmentId: resources.environmentId,
                status: deployments.status,
                spec: deployments.spec,
                prefix,
                createdAt: deployments.createdAt,
                finishedAt: deployments.finishedAt,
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
                    sql`coalesce(${prefix}, '') = ''`,
                ),
            )
            .orderBy(
                deployments.resourceId,
                deployments.status,
                prefix,
                specHash,
                desc(deployments.createdAt),
            ),
    ]);

    const claims = Map.groupBy(
        unprefixed.flatMap((row) => snapshotServices(row).map((name) => ({ name, row }))),
        ({ name }) => name,
    );

    return (name, created) => {
        const deploys = (claims.get(name) ?? []).map(({ row }) => ({
            ...row,
            readable: canReadSecrets(access, row),
            start: row.createdAt.getTime(),
            end: row.status === "running" ? now : (row.finishedAt ?? row.createdAt).getTime(),
        }));

        if (!deploys.length) {
            const named = owners.filter(({ slug }) => name.startsWith(`${slug}-`));

            return named.length > 0 && named.every((owner) => canReadSecrets(access, owner));
        }

        const time = Date.parse(created ?? "");

        // Without its recorded prefix, the names of an old deployment are a guess.
        if (
            deploys.some(
                ({ status, prefix, readable, end }) =>
                    status === "ready" && prefix === "" && readable && time <= end,
            )
        )
            return true;

        const during = deploys.filter(({ start, end }) => start <= time && time <= end);

        return during.length > 0 && during.every(({ readable }) => readable);
    };
}
