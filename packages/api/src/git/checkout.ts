import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { DeploymentError } from "@clowder/db/deployments";
import type { GitCheckout } from "@clowder/uncloud/build";
import { clusters, projects, resources } from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";

import { getBoundGitRepository } from "../routers/connections";
import { checkoutGitCommit } from ".";

/** The worker's `CheckoutSource`: writes the files of a Git commit to `directory`. */
export async function checkoutSource(
    db: Database,
    resourceId: string,
    source: GitCheckout,
    commit: string,
    directory: string,
    signal: AbortSignal,
) {
    const [row] = await db
        .select({ organizationId: clusters.organizationId })
        .from(resources)
        .innerJoin(projects, eq(projects.id, resources.projectId))
        .innerJoin(clusters, eq(clusters.id, projects.clusterId))
        .where(eq(resources.id, resourceId));

    if (!row) throw new DeploymentError("This resource no longer exists.");

    try {
        // The connection must still belong to the resource's organization.
        const repo = await getBoundGitRepository(
            db,
            row.organizationId,
            source.connectionId,
            source.repositoryUrl,
            source.branch,
        );

        await checkoutGitCommit(repo, commit, directory, signal);
    } catch (error) {
        // These messages are written for users and never hold credentials. Cancelling isn't a failure.
        if (error instanceof ORPCError && !signal.aborted)
            throw new DeploymentError(`${error.message}.`);

        throw error;
    }
}
