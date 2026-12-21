import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import {
    deploymentLogs,
    deployments,
    type DeploymentMetadata,
    type GitProvider,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { resourceBuilder } from "@clowder/db/builders";
import { composeBuilds } from "@clowder/uncloud/build-spec";
import { ComposeVariableError } from "@clowder/uncloud/compose";
import { ManifestError, parseManifests } from "@clowder/kubernetes/manifests";
import { checkManifestReferences, checkVariableReferences } from "@clowder/workflows/references";
import { and, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";

import {
    composeConfigFiles,
    formatComposeFile,
    resourceComposePrefix,
    resourceEnv,
} from "@clowder/uncloud/compose";
import { composePath, readGitFiles, validateGitPath, type GitRepository } from "../git";

type Transaction = Pick<Database, "select" | "insert" | "execute">;

const maxComposeBytes = 4 * 1024 * 1024;

/** A relative `configs.*.file` path as a repository path, resolved against the Compose file. */
export function configFilePath(composePath: string, file: string) {
    // A path leaving the repository normalizes to `../…`, which validateGitPath rejects.
    return validateGitPath(posix.normalize(posix.join(posix.dirname(composePath), file)));
}

/**
 * Reads the relative `configs.*.file` paths of `compose` (or just `files`) from Git at the
 * source's revision, resolved against the directory of the source's Compose file. Call before
 * locking the resource row: it fetches the commit.
 */
export async function readComposeConfigFiles(
    repo: GitRepository,
    source: { path: string; app?: boolean; revision: string },
    compose: string,
    files = composeConfigFiles(compose),
): Promise<Record<string, string>> {
    if (files.length === 0) return {};

    const paths = new Map(files.map((file) => [file, configFilePath(composePath(source), file)]));

    let contents: Record<string, string>;

    try {
        contents = await readGitFiles(repo, [...paths.values()], source.revision);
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

        throw new ORPCError("BAD_REQUEST", { message: error.message });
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

export async function validateResourceDeployment(
    db: Pick<Database, "select" | "execute">,
    resource: typeof resources.$inferSelect,
    clusterId: string,
    configFiles: Record<string, string> = {},
) {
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

    const env = resourceEnv(resource);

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

    // Fail fast on broken references; the worker resolves them again at deploy time.
    try {
        if (manifests) await checkManifestReferences(db, clusterId, resource.id, spec);
        else {
            await checkVariableReferences(db, clusterId, resource.id, spec, env);
            builds = composeBuilds(spec).length > 0;
        }
    } catch (error) {
        if (!(error instanceof ComposeVariableError || error instanceof ManifestError)) throw error;
        throw new ORPCError("BAD_REQUEST", { message: error.message });
    }

    if (builds && !resource.gitSource)
        throw new ORPCError("BAD_REQUEST", {
            message:
                "Services with `build` need the resource connected to a Git repository. Connect one in its settings, or set `image` instead.",
        });

    if (builds && !(await resourceBuilder(db, clusterId, resource.id)))
        throw new ORPCError("BAD_REQUEST", {
            message: "Add a builder on the cluster page to build this resource's images.",
        });

    const [active] = await db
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

    return { spec, prefix, env };
}

export async function insertResourceDeployment(
    tx: Transaction,
    _db: Database,
    resource: typeof resources.$inferSelect,
    clusterId: string,
    recreate: boolean,
    metadata: DeploymentMetadata,
    configFiles: Record<string, string> = {},
): Promise<string> {
    const { spec, prefix, env } = await validateResourceDeployment(
        tx,
        resource,
        clusterId,
        configFiles,
    );

    // The source may change before the worker gets to it. Saved even when `builds` is false: the
    // worker decides after interpolation, where `pull_policy: ${POLICY}` may still turn on a build.
    const git = resource.gitSource
        ? {
              connectionId: resource.gitConnectionId,
              repositoryUrl: resource.gitSource.repositoryUrl,
              branch: resource.gitSource.branch,
              path: composePath(resource.gitSource),
              revision: resource.gitSource.revision,
          }
        : undefined;

    const deploymentId = randomUUID();
    await tx.insert(deployments).values({
        id: deploymentId,
        jobId: deploymentId,
        clusterId,
        resourceId: resource.id,
        name: "DeployResource",
        status: "queued",
        spec,
        metadata: git ? { ...metadata, git } : metadata,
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
