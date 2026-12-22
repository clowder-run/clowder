import type { Database } from "@clowder/db";
import { deployments, resourceDeploymentInputs, resources } from "@clowder/db/schema/index";
import { snapshotServices } from "@clowder/uncloud/stale-services";
import { and, desc, eq, ne, sql } from "drizzle-orm";

import { hasScope, type Access } from "./scopes";
import { canReadSecrets, readsEveryValue } from "./secrets";

/**
 * Tells whether `access` reads the values in an Uncloud service's containers: those of the resource
 * that deployed it last. Without prefixes that may be another one than the resource it's shown for,
 * and a deploy that failed or still runs may have replaced it or not, so it counts too.
 */
export async function serviceReader(
    db: Database,
    access: Access,
    clusterId: string,
    names: string[],
): Promise<(name: string) => boolean> {
    if (readsEveryValue(access)) return () => true;

    if (!names.length || !hasScope(access.grants, { domain: "resources", action: "secrets" }))
        return () => false;

    const { prefix } = resourceDeploymentInputs;
    const specHash = sql`md5(${deployments.spec})`;

    // Every attempt that reached the cluster is kept, so a service's last one is among these.
    const rows = await db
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
                // Most have a prefix of their own, which saves reading them.
                sql`(coalesce(${prefix}, '') = '' or exists (
                    select 1 from jsonb_array_elements_text(${JSON.stringify(names)}::jsonb) as service(name)
                    where starts_with(service.name, ${prefix} || '-')
                ))`,
            ),
        )
        .orderBy(
            deployments.resourceId,
            deployments.status,
            prefix,
            specHash,
            desc(deployments.createdAt),
        );

    const deploys = Map.groupBy(
        rows.flatMap((row) => snapshotServices(row).map((name) => ({ name, row }))),
        ({ name }) => name,
    );

    const end = ({ status, createdAt, finishedAt }: (typeof rows)[number]) =>
        status === "running" ? Infinity : (finishedAt ?? createdAt).getTime();

    return (name) => {
        const all = (deploys.get(name) ?? []).map(({ row }) => row);

        const last = all
            .filter(({ status }) => status === "ready")
            .toSorted((left, right) => end(right) - end(left))[0];

        // Never deployed as far as anyone knows, so its values may be anyone's.
        if (!last) return false;

        return all
            .filter((row) => row === last || end(row) >= last.createdAt.getTime())
            .every((row) => canReadSecrets(access, row));
    };
}
