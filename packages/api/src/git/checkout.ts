import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { DeploymentError } from "@clowder/db/deployments";
import { clusters, projects, resources } from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";

import { getBoundGitRepository } from "../routers/connections";
import { checkoutGitCommit } from ".";

/** The worker's `CheckoutSource`: writes the files of a resource's Git commit to `directory`. */
export async function checkoutSource(
    db: Database,
    resourceId: string,
    commit: string,
    directory: string,
) {
    const [row] = await db
        .select({
            connectionId: resources.gitConnectionId,
            source: resources.gitSource,
            organizationId: clusters.organizationId,
        })
        .from(resources)
        .innerJoin(projects, eq(projects.id, resources.projectId))
        .innerJoin(clusters, eq(clusters.id, projects.clusterId))
        .where(eq(resources.id, resourceId));

    if (!row?.connectionId || !row.source)
        throw new DeploymentError("This resource is no longer connected to a Git repository.");

    try {
        const repo = await getBoundGitRepository(
            db,
            row.organizationId,
            row.connectionId,
            row.source.repositoryUrl,
            row.source.branch,
        );

        await checkoutGitCommit(repo, commit, directory);
    } catch (error) {
        // These messages are written for users and never hold credentials.
        if (error instanceof ORPCError) throw new DeploymentError(`${error.message}.`);

        throw error;
    }
}
