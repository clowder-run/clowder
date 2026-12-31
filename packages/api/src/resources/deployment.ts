import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import {
    deploymentLogs,
    deployments,
    type DeploymentMetadata,
    type GitProvider,
    type ResourceGitSource,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { resourceBuilder } from "@clowder/db/builders";
import { composeBuilds } from "@clowder/uncloud/build-spec";
import { ComposeVariableError } from "@clowder/uncloud/compose";
import { pullableImages } from "@clowder/uncloud/compose-images";
import { ManifestError, parseManifests } from "@clowder/kubernetes/manifests";
import { checkManifestReferences, checkVariableReferences } from "@clowder/workflows/references";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";

import {
    composeConfigFiles,
    formatComposeFile,
    resourceComposePrefix,
    resourceEnv,
} from "@clowder/uncloud/compose";
import { composePath, readGitFiles, validateGitPath, type GitRepository } from "../git";
import { settingsWithEnv } from "./variables";

type Transaction = Pick<Database, "select" | "insert" | "update" | "execute">;

const maxComposeBytes = 4 * 1024 * 1024;

/** A relative `configs.*.file` path as a repository path, resolved against the Compose file. */
export function configFilePath(composePath: string, file: string) {
    // A path leaving the repository normalizes to `../…`, which validateGitPath rejects.
    return validateGitPath(posix.normalize(posix.join(posix.dirname(composePath), file)));
}

/**
 * Reads the relative `configs.*.file` paths of `compose` (or just `files`) from Git at the
 * source's revision, resolved against the directory of the source's Compose file. Call before
 * locking the resource row: it fetches the commit, unless `read` serves already fetched files.
 */
export async function readComposeConfigFiles(
    repo: GitRepository,
    source: { path: string; app?: boolean; revision: string },
    compose: string,
    files = composeConfigFiles(compose),
    read = readGitFiles,
): Promise<Record<string, string>> {
    if (files.length === 0) return {};

    const paths = new Map(files.map((file) => [file, configFilePath(composePath(source), file)]));

    let contents: Record<string, string>;

    try {
        contents = await read(repo, [...paths.values()], source.revision);
    } catch (error) {
        // A missing file is a Compose mistake, not a missing resource.
        if (error instanceof ORPCError && error.code === "NOT_FOUND")
            throw new ORPCError("BAD_REQUEST", { message: `Compose config: ${error.message}.` });
        throw error;
    }

    return Object.fromEntries([...paths].map(([file, path]) => [file, contents[path] ?? ""]));
}

/** The manifests' objects; a BAD_REQUEST says what's wrong with them. */
export function validateManifests(spec: string) {
    try {
        return parseManifests(spec);
    } catch (error) {
        if (!(error instanceof ManifestError)) throw error;

        throw new ORPCError("BAD_REQUEST", { message: error.message, cause: error });
    }
}

/**
 * Validates the saved draft and records a queued deployment of it. Call inside the transaction
 * that locked the resource row, then enqueue the returned id after it commits.
 * `configFiles` comes from `readComposeConfigFiles` for Git-backed resources.
 */
// The deployment source for a Git connection's provider; a plain Git server is just "git".
export function deploymentSource(provider: GitProvider): DeploymentMetadata["source"] {
    return provider === "generic" ? "git" : provider;
}

/** The Variables, name prefix and config file edits `row` had when it deployed `shipped`; `row` must be locked. */
export function shippedDraft(
    row: typeof resources.$inferSelect,
    shipped: Pick<typeof resourceDeploymentInputs.$inferSelect, "prefix" | "configFiles"> & {
        env: string;
        metadata: DeploymentMetadata | null;
    },
) {
    const edited = Object.fromEntries(
        (shipped.metadata?.configOverrides ?? []).flatMap((file) => {
            const value = shipped.configFiles[file];

            return value === undefined ? [] : [[file, value]];
        }),
    );

    return {
        settings: sql`${settingsWithEnv(row, shipped.env)} || jsonb_build_object('prefixNames', ${shipped.prefix !== ""}::boolean)`,
        draftConfigFiles: Object.keys(edited).length ? edited : null,
    };
}

/**
 * The commit `resource`'s Git source goes back to when its last deployment is a rollback that failed
 * or was cancelled, unless the source moved on since. The row must be locked.
 */
export async function commitBeforeRollback(
    tx: Pick<Database, "select">,
    resource: Pick<typeof resources.$inferSelect, "id" | "gitSource">,
) {
    const [last] = await tx
        .select({ status: deployments.status, metadata: deployments.metadata })
        .from(deployments)
        .where(and(eq(deployments.resourceId, resource.id), eq(deployments.name, "DeployResource")))
        .orderBy(desc(deployments.createdAt))
        .limit(1);

    const { git, replacedCommit } = last?.metadata ?? {};

    if (
        (last?.status !== "failed" && last?.status !== "cancelled") ||
        git?.revision !== resource.gitSource?.revision ||
        !isFromSource(resource.gitSource, git)
    )
        return undefined;

    return replacedCommit;
}

/** Whether a deployment's Git snapshot came from `source`, at whatever commit. */
export function isFromSource(source: ResourceGitSource | null, git: DeploymentMetadata["git"]) {
    return (
        source !== null &&
        git !== undefined &&
        source.repositoryUrl === git.repositoryUrl &&
        source.branch === git.branch &&
        composePath(source) === git.path &&
        (source.app ? source.path : undefined) === git.app
    );
}

/** The Git source a deployment records. */
export function deployedGitSource({
    gitConnectionId,
    gitSource,
}: Pick<
    typeof resources.$inferSelect,
    "gitConnectionId" | "gitSource"
>): DeploymentMetadata["git"] {
    if (!gitSource) return undefined;

    return {
        connectionId: gitConnectionId,
        repositoryUrl: gitSource.repositoryUrl,
        branch: gitSource.branch,
        path: composePath(gitSource),
        ...(gitSource.app && { app: gitSource.path }),
        revision: gitSource.revision,
    };
}

export async function insertResourceDeployment(
    tx: Transaction,
    resource: typeof resources.$inferSelect,
    clusterId: string,
    recreate: boolean,
    metadata: DeploymentMetadata,
    configFiles: Record<string, string> = {},
): Promise<string> {
    // Imported workloads are only shown. Every path that queues a deploy comes through here.
    if (resource.imported)
        throw new ORPCError("BAD_REQUEST", {
            message: `"${resource.name}" is imported from the cluster. Clowder never deploys it.`,
        });

    const spec = resource.draftSpec;

    const manifests = resource.type === "manifests";

    if (!spec?.trim())
        throw new ORPCError("BAD_REQUEST", {
            message: manifests
                ? "Save the manifests before deploying."
                : "Save a Compose spec before deploying.",
        });

    const size = [spec, ...Object.values(configFiles)].reduce(
        (total, text) => total + Buffer.byteLength(text),
        0,
    );

    if (size > maxComposeBytes)
        throw new ORPCError("BAD_REQUEST", {
            message: "Compose and its config files must not exceed 4 MiB.",
        });

    const prefix = resourceComposePrefix(resource) ?? "";

    if (manifests) {
        if (validateManifests(spec).length === 0)
            throw new ORPCError("BAD_REQUEST", { message: "The manifests define no objects." });
    } else {
        try {
            if (formatComposeFile(spec, prefix).serviceCount === 0)
                throw new Error("Compose must contain at least one service.");
        } catch {
            throw new ORPCError("BAD_REQUEST", {
                message:
                    "Save a valid Compose spec containing at least one service before deploying.",
            });
        }
    }

    let builds = false;
    let env: string;

    // Fail fast on broken references; the worker resolves them again at deploy time.
    try {
        env = resourceEnv(resource);

        if (manifests) await checkManifestReferences(tx, clusterId, resource.id, spec);
        else {
            await checkVariableReferences(tx, clusterId, resource.id, spec, env);
            builds = composeBuilds(spec).length > 0;
        }
    } catch (error) {
        if (!(error instanceof ComposeVariableError || error instanceof ManifestError)) throw error;
        throw new ORPCError("BAD_REQUEST", { message: error.message, cause: error });
    }

    if (builds && !resource.gitSource)
        throw new ORPCError("BAD_REQUEST", {
            message:
                "Services with `build` need the resource connected to a Git repository. Connect one in its settings, or set `image` instead.",
        });

    if (builds && !(await resourceBuilder(tx, clusterId, resource.id)))
        throw new ORPCError("BAD_REQUEST", {
            message: "Add a builder on the cluster page to build this resource's images.",
        });

    // The source may change before the worker gets to it. Saved even when `builds` is false: the
    // worker decides after interpolation, where `pull_policy: ${POLICY}` may still turn on a build.
    const git = deployedGitSource(resource);

    const [active] = await tx
        .select({ id: deployments.id })
        .from(deployments)
        .where(
            and(
                eq(deployments.resourceId, resource.id),
                inArray(deployments.status, ["queued", "running"]),
            ),
        )
        .limit(1);

    if (active)
        throw new ORPCError("CONFLICT", {
            message: "This resource already has an active deployment.",
        });

    const { draftPulls } = resource;

    // Only services the Compose file still has, and that didn't become a build since.
    const pull = draftPulls
        ? pullableImages(spec).flatMap(({ service }) =>
              draftPulls.includes(service) ? [service] : [],
          )
        : [];

    if (draftPulls)
        await tx.update(resources).set({ draftPulls: null }).where(eq(resources.id, resource.id));

    const deploymentId = randomUUID();
    await tx.insert(deployments).values({
        id: deploymentId,
        jobId: deploymentId,
        clusterId,
        resourceId: resource.id,
        name: "DeployResource",
        status: "queued",
        spec,
        metadata: {
            ...metadata,
            ...(pull.length && { pull }),
            environmentId: resource.environmentId,
            ...(git && { git }),
        },
    });
    await tx
        .insert(resourceDeploymentInputs)
        .values({ deploymentId, prefix, env, recreate, configFiles });
    await tx.insert(deploymentLogs).values({
        deploymentId,
        text: "Resource deployment queued. Saved Compose snapshot captured.",
        metadata: { level: "info" },
    });

    return deploymentId;
}
