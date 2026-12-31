import type { deployments, resources } from "@clowder/db/schema/index";
import { isDeepStrictEqual } from "node:util";
import { deployedGitSource } from "./deployment";
import { stagedPulls } from "@clowder/uncloud/compose-images";
import { hasUnreadableEnv, resourceComposePrefix, resourceEnv } from "@clowder/uncloud/compose";

type Current = Pick<
    typeof resources.$inferSelect,
    | "draftSpec"
    | "draftConfigFiles"
    | "draftPulls"
    | "gitSource"
    | "gitConnectionId"
    | "settings"
    | "slug"
    | "pendingDelete"
    | "imported"
>;

/** What a deployment shipped; the inputs are null for one from before they were kept. */
type Shipped = Pick<typeof deployments.$inferSelect, "spec" | "metadata"> & {
    env: string | null;
    prefix: string | null;
    configFiles: Record<string, string> | null;
};

/**
 * Whether deploying a resource again ships what `failed` did, not edits made since. Values it
 * references in other resources are read again, like on every deploy.
 */
export function shipsWhatFailed(resource: Current, failed: Shipped) {
    const { configOverrides = [], git, pull = [] } = failed.metadata ?? {};
    const drafts = resource.draftConfigFiles ?? {};

    return (
        !resource.imported &&
        !resource.pendingDelete &&
        // Deploying again wouldn't pull the newer image it was for.
        pull.length === 0 &&
        stagedPulls(resource.draftSpec, resource.draftPulls).length === 0 &&
        failed.spec !== null &&
        failed.spec === resource.draftSpec &&
        !hasUnreadableEnv(resource) &&
        failed.env === resourceEnv(resource) &&
        // It names the volumes too, so another one would start with empty ones.
        failed.prefix === (resourceComposePrefix(resource) ?? "") &&
        // Config files are read from there again.
        isDeepStrictEqual(git, deployedGitSource(resource)) &&
        configOverrides.every((file) => drafts[file] !== undefined) &&
        Object.entries(drafts).every(([file, content]) => failed.configFiles?.[file] === content)
    );
}
