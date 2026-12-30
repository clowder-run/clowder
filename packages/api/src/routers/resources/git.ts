import { posix } from "node:path";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { clusters, projects, resources } from "@clowder/db/schema/index";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../../audit";
import { clusterUc, organizationProcedure, requireAuth, resourceMiddleware } from "../..";
import {
    assertWrittenReferencesAllowed,
    canReadEveryReference,
    scope,
    type Access,
} from "../../scopes";
import {
    assertNothingHidden,
    assertPublishable,
    assertSpecVisible,
    canReadSecrets,
    hideFileError,
    restoreComments,
    shownDraft,
} from "../../secrets";
import { referenceEnv } from "@clowder/workflows/references";
import { unwrap } from "@clowder/uncloud";
import { appCompose } from "@clowder/uncloud/build-spec";
import { composeConfigFiles, formatComposeFile } from "@clowder/uncloud/compose";
import {
    gitBlobId,
    listGitFiles,
    manifestFiles,
    pushGitFile,
    readEnvExample,
    readGitFile,
    validateGitPath,
    type GitRepository,
} from "../../git";
import {
    configFilePath,
    readComposeConfigFiles,
    validateManifests,
} from "../../resources/deployment";
import {
    getBoundGitRepository,
    getGitConnection,
    gitFilePath,
    gitMessage,
    gitRevision,
    gitText,
    registerGitWebhook,
} from "../connections";

export const gitSourceInput = v.object({
    // Null or omitted reads a public repository anonymously.
    connectionId: v.nullish(v.pipe(v.string(), v.uuid()), null),
    repositoryUrl: v.pipe(v.string(), v.maxLength(4096)),
    branch: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
    path: gitFilePath,
});

export const resourceEditInput = {
    projectId: v.pipe(v.string(), v.uuid()),
    resourceId: v.pipe(v.string(), v.uuid()),
    expectedSpec: v.nullable(gitText),
    expectedSource: v.nullable(v.object({ ...gitSourceInput.entries, revision: gitRevision })),
};

const resourceEditSchema = v.object(resourceEditInput);

// The names a directory's Compose file goes by, in the order Compose picks them.
const composeFileNames = [
    "compose.yaml",
    "compose.yml",
    "docker-compose.yml",
    "docker-compose.yaml",
];

export function resolveComposePath(path: string, files: string[]): string {
    const directory = path === "." ? "" : validateGitPath(path.replace(/\/$/, ""));

    if (files.includes(directory)) return directory;
    const prefix = directory ? `${directory}/` : "";

    for (const filename of composeFileNames) {
        if (files.includes(`${prefix}${filename}`)) return `${prefix}${filename}`;
    }

    throw new ORPCError("NOT_FOUND", {
        message:
            "No Compose file found. Choose a file or a directory containing compose.yaml, compose.yml, docker-compose.yml, or docker-compose.yaml.",
    });
}

/** A path as the repository names it: `./api/` is `api`, and `./` the root, `.`. */
export const gitTarget = (path: string) =>
    path.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "") || ".";

/**
 * What a Git path deploys: a Compose file, or else the repository as the app, built from the
 * Dockerfile it names or from a directory. A directory with a Compose file deploys that file; naming
 * its Dockerfile, such as `./Dockerfile`, builds that instead. A bare `.`, how the dashboard first
 * adds a repository, finds nothing when the root has neither while Compose files sit deeper, so the
 * dashboard lists them to pick from; `./` builds the root regardless.
 */
export function resolveGitSource(path: string, files: string[]) {
    const target = gitTarget(path);

    // A file named like a Dockerfile, such as `Dockerfile` or `docker/web.Dockerfile`, as the palette lists them.
    // Any other file stays a Compose file, whatever its extension.
    if (files.includes(target) && /^(?:.+\.)?Dockerfile(?:\..+)?$/iu.test(posix.basename(target)))
        return { path: target, app: true as const, dockerfile: true };

    try {
        return { path: resolveComposePath(target, files), app: false as const };
    } catch (error) {
        const prefix = target === "." ? "" : `${target}/`;

        const nestedCompose =
            path === "." &&
            !files.includes("Dockerfile") &&
            files.some((file) => composeFileNames.includes(posix.basename(file)));

        if (
            !(error instanceof ORPCError && error.code === "NOT_FOUND") ||
            !files.some((file) => file.startsWith(prefix)) ||
            nestedCompose
        )
            throw error;

        return { path: target, app: true as const, dockerfile: false };
    }
}

/** A manifests file, or a directory ("." is the root) holding `*.yaml` or `*.yml` files. */
export function resolveManifestsPath(path: string, files: string[]): string {
    const trimmed = path.replace(/\/$/u, "");
    const target = trimmed === "" || trimmed === "." ? "." : validateGitPath(trimmed);

    if (/\.ya?ml$/iu.test(target) && files.includes(target)) return target;

    if (manifestFiles(target, files).length > 0) return target;

    throw new ORPCError("NOT_FOUND", {
        message:
            "No manifests found. Choose a .yaml or .yml file, or a directory containing .yaml or .yml files.",
    });
}

/**
 * Manifests read from a directory join several files, so there is no one file to commit edits to.
 * `resolveManifestsPath` only resolves files named `.yaml` or `.yml`.
 */
export function assertPushable(type: string | null, path: string, app = false) {
    if (app)
        throw new ORPCError("BAD_REQUEST", {
            message:
                "Clowder keeps this resource's Compose file, so there is nothing to commit. Deploy to use the draft.",
        });

    if (type === "manifests" && !/\.ya?ml$/iu.test(path))
        throw new ORPCError("BAD_REQUEST", {
            message:
                "These manifests come from a Git directory, so Clowder can't commit edits to them. Commit them in Git and pull, or disconnect the resource from Git.",
        });
}

/** The config files at a resource's synced commit, or null when Git can't be read. */
export async function readBranchConfigFiles(
    db: Database,
    organizationId: string,
    source: Pick<typeof resources.$inferSelect, "gitSource" | "gitConnectionId">,
    compose: string,
) {
    const { gitSource } = source;

    if (!gitSource) return null;

    if (composeConfigFiles(compose).length === 0) return {};

    try {
        const repo = await getBoundGitRepository(
            db,
            organizationId,
            source.gitConnectionId,
            gitSource.repositoryUrl,
            gitSource.branch,
        );

        return await readComposeConfigFiles(repo, gitSource, compose);
    } catch {
        return null;
    }
}

/** A public repository is read without credentials, so there is nothing to commit with. */
export function assertConnected(connectionId: string | null) {
    if (!connectionId)
        throw new ORPCError("BAD_REQUEST", {
            message:
                "This is a public repository, so Clowder can't commit edits to it. Commit them in Git and pull, or disconnect the resource from Git.",
        });
}

/** Checks a Compose file, or Kubernetes manifests. */
export function validateSpec(spec: string, manifests: boolean) {
    if (manifests) validateManifests(spec);
    else validateCompose(spec);
}

export function validateCompose(spec: string) {
    try {
        formatComposeFile(spec, "");
    } catch (error) {
        throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Invalid Compose file.",
            cause: error,
        });
    }
}

/** Whether the project's cluster has reserved a domain; false when its sidecar doesn't answer. */
export async function hasClusterDomain(db: Database, projectId: string) {
    const [cluster] = await db
        .select({
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
        })
        .from(projects)
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(eq(projects.id, projectId));

    const uc = cluster && clusterUc(cluster);

    if (!uc) return false;

    return unwrap(uc.GET("/api/v1/cluster/domain", { signal: AbortSignal.timeout(5_000) })).then(
        () => true,
        () => false,
    );
}

/**
 * Reads a Compose file, or for a `manifests` resource its manifests, as a new Git source in
 * `projectId`, which an app source's Compose file needs to know its cluster's domain.
 */
export async function loadGitSource(
    db: Database,
    organizationId: string,
    source: v.InferOutput<typeof gitSourceInput>,
    manifests: boolean,
    projectId: string,
) {
    const repo = await getGitConnection(
        db,
        organizationId,
        source.connectionId,
        source.repositoryUrl,
        source.branch,
    );

    const tree = await listGitFiles(repo);

    const resolved = manifests
        ? { path: resolveManifestsPath(source.path, tree.files), app: false as const }
        : resolveGitSource(source.path, tree.files);

    const { path, app } = resolved;

    // A directory, of manifests or to build, watches itself.
    const watchPath = tree.files.includes(path) ? posix.dirname(path) : path;
    const file = await readGitFile(repo, app ? null : path, watchPath);

    if (!app) validateSpec(file.content, manifests);

    return {
        draftSpec: app
            ? appCompose(repo.url, path, resolved.dockerfile, await hasClusterDomain(db, projectId))
            : file.content,
        draftConfigFiles: null,
        gitConnectionId: source.connectionId,
        gitSource: {
            repositoryUrl: repo.url,
            branch: repo.branch,
            path,
            ...(app && { app }),
            revision: file.revision,
            message: file.message,
            blob: file.blob,
            tree: file.tree,
            autoDeploy: false,
            watchPath,
        },
    };
}

// The Git source of a draft with changes that are not committed yet, if any.
export function unpushedGitSource(resource: typeof resources.$inferSelect) {
    const { gitConnectionId: connectionId, gitSource: source, draftSpec: content } = resource;

    // An app source's Compose file is never in Git.
    if (!source || source.app || content === null) return null;

    const active = new Set(composeConfigFiles(content));

    const files = Object.fromEntries(
        Object.entries(resource.draftConfigFiles ?? {}).filter(([file]) => active.has(file)),
    );

    if (gitBlobId(content, source.revision) === source.blob && Object.keys(files).length === 0)
        return null;

    return { connectionId, source, content, files };
}

/** Refuses replacing uncommitted edits that are hidden from whoever would lose them. */
function assertEditsVisible(access: Access, resource: typeof resources.$inferSelect) {
    if (canReadSecrets(access, resource)) return;

    if (Object.keys(resource.draftConfigFiles ?? {}).length)
        throw new ORPCError("FORBIDDEN", {
            message:
                "This resource has uncommitted config files that are hidden from you, so replacing them takes the Secrets permission.",
        });

    const committed = resource.gitSource && !resource.gitSource.app && !unpushedGitSource(resource);

    if (!committed) assertSpecVisible(access, resource);
}

/** The file `resource` comes from as it is in Git, for `assertPublishable`, which else needs none. */
export async function committedSpec(
    access: Access,
    resource: typeof resources.$inferSelect,
    repo: GitRepository,
) {
    if (!resource.gitSource || canReadSecrets(access, resource)) return "";

    return (await readGitFile(repo, resource.gitSource.path)).content;
}

// Lock the row during network operations so a concurrent draft edit cannot be lost.
export async function lockedComposeResource(
    db: Pick<Database, "select">,
    access: Access,
    input: v.InferOutput<typeof resourceEditSchema>,
) {
    const { resourceId, projectId } = input;

    const [resource] = await db
        .select()
        .from(resources)
        .where(and(eq(resources.id, resourceId), eq(resources.projectId, projectId)))
        .for("update");

    if (!resource) throw new ORPCError("NOT_FOUND", { message: "Compose resource not found." });
    assertComposeSnapshot(access, resource, input);

    return resource;
}

function assertComposeSnapshot(
    access: Access,
    resource: typeof resources.$inferSelect,
    input: v.InferOutput<typeof resourceEditSchema>,
) {
    const { expectedSpec, expectedSource } = input;

    // Someone its values are hidden from sends back the draft they were shown. Whether another text
    // is the real one isn't theirs to know.
    const shown = canReadSecrets(access, resource) ? resource.draftSpec : shownDraft(resource);

    if (shown !== expectedSpec) {
        throw new ORPCError("CONFLICT", {
            message: "The saved draft changed. Reload the resource before replacing or pushing it.",
        });
    }

    if (
        resource.gitConnectionId !== (expectedSource?.connectionId ?? null) ||
        (resource.gitSource?.repositoryUrl ?? null) !== (expectedSource?.repositoryUrl ?? null) ||
        (resource.gitSource?.branch ?? null) !== (expectedSource?.branch ?? null) ||
        (resource.gitSource?.path ?? null) !== (expectedSource?.path ?? null) ||
        (resource.gitSource?.revision ?? null) !== (expectedSource?.revision ?? null)
    ) {
        throw new ORPCError("CONFLICT", {
            message:
                "The Git source changed. Reload the resource before saving or changing its source.",
        });
    }
}

export const resourceGitRouter = {
    setGitSource: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.set_git_source", "resource", ["branch", "path"]))
        .input(v.object({ ...resourceEditInput, ...gitSourceInput.entries }))
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db, organizationId, resource }, input }) => {
            assertComposeSnapshot(access, resource, input);

            const source = await loadGitSource(
                db,
                organizationId,
                input,
                resource.type === "manifests",
                input.projectId,
            ).catch((error) => {
                throw hideFileError(access, resource, error);
            });

            if (resource.type === "manifests") {
                await assertWrittenReferencesAllowed(
                    db,
                    access,
                    input.projectId,
                    referenceEnv({ type: "manifests", settings: null }, source.draftSpec),
                    referenceEnv(resource, resource.draftSpec ?? resource.spec),
                    resource.id,
                );
            }

            return db.transaction(async (tx) => {
                assertEditsVisible(access, await lockedComposeResource(tx, access, input));

                const [updated] = await tx
                    .update(resources)
                    .set(source)
                    .where(eq(resources.id, input.resourceId))
                    .returning();

                return updated!;
            });
        }),
    /** The repository's `.env.example` at the synced commit, for the Variables it says are needed. */
    getEnvExample: organizationProcedure
        .meta(scope("resources", "write"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { db, organizationId, resource } }) => {
            const { gitSource, gitConnectionId } = resource;

            if (!gitSource)
                throw new ORPCError("BAD_REQUEST", { message: "This resource has no Git source." });

            const repo = await getBoundGitRepository(
                db,
                organizationId,
                gitConnectionId,
                gitSource.repositoryUrl,
                gitSource.branch,
            );

            return readEnvExample(repo, gitSource.path, gitSource.revision);
        }),
    pullGitSource: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.pull_git", "resource"))
        .input(v.object(resourceEditInput))
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db, organizationId, resource }, input }) => {
            assertComposeSnapshot(access, resource, input);

            if (!input.expectedSource)
                throw new ORPCError("BAD_REQUEST", { message: "This resource has no Git source." });
            const source = input.expectedSource;

            const repo = await getGitConnection(
                db,
                organizationId,
                source.connectionId,
                source.repositoryUrl,
                source.branch,
            );

            const app = resource.gitSource?.app === true;

            const file = await readGitFile(
                repo,
                app ? null : source.path,
                resource.gitSource?.watchPath,
            );

            try {
                if (!app) validateSpec(file.content, resource.type === "manifests");
            } catch (error) {
                throw hideFileError(access, resource, error);
            }

            if (!app && resource.type === "manifests") {
                await assertWrittenReferencesAllowed(
                    db,
                    access,
                    input.projectId,
                    referenceEnv({ type: "manifests", settings: null }, file.content),
                    referenceEnv(resource, resource.draftSpec ?? resource.spec),
                    resource.id,
                );
            }

            return db.transaction(async (tx) => {
                const resource = await lockedComposeResource(tx, access, input);

                if (!resource.gitSource)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "This resource has no Git source.",
                    });

                if (!resource.gitSource.app) assertEditsVisible(access, resource);

                const [updated] = await tx
                    .update(resources)
                    .set({
                        // An app source's Compose file is Clowder's, so only the commit moves.
                        ...(!resource.gitSource.app && {
                            draftSpec: file.content,
                            draftConfigFiles: null,
                        }),
                        gitSource: {
                            ...resource.gitSource,
                            revision: file.revision,
                            message: file.message,
                            blob: file.blob,
                            tree: file.tree,
                        },
                    })
                    .where(eq(resources.id, resource.id))
                    .returning();

                return updated!;
            });
        }),
    detachGitSource: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.detach_git", "resource"))
        .input(v.object(resourceEditInput))
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db }, input }) =>
            db.transaction(async (tx) => {
                const { draftConfigFiles, ...locked } = await lockedComposeResource(
                    tx,
                    access,
                    input,
                );

                // The draft stays, but not the edits to files next to it.
                if (Object.keys(draftConfigFiles ?? {}).length)
                    assertEditsVisible(access, { ...locked, draftConfigFiles });

                const [updated] = await tx
                    .update(resources)
                    .set({ gitConnectionId: null, gitSource: null, draftConfigFiles: null })
                    .where(eq(resources.id, input.resourceId))
                    .returning();

                return updated!;
            }),
        ),
    setGitWatch: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.set_git_watch", "resource", ["autoDeploy"]))
        .input(
            v.object({
                ...resourceEditInput,
                autoDeploy: v.boolean(),
                watchPath: v.pipe(v.string(), v.trim(), v.maxLength(4096)),
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db, organizationId, resource }, input }) => {
            assertComposeSnapshot(access, resource, input);

            // Later commits deploy without a caller whose access to their references could be checked.
            if (
                input.autoDeploy &&
                resource.type === "manifests" &&
                !resource.gitSource?.app &&
                !canReadEveryReference(access)
            )
                throw new ORPCError("FORBIDDEN", {
                    message:
                        "Auto-deploying manifests needs access to every resource they could reference.",
                });

            if (!input.expectedSource)
                throw new ORPCError("BAD_REQUEST", { message: "This resource has no Git source." });
            const source = input.expectedSource;
            const directory = input.watchPath.replace(/\/+$/, "");

            const watchPath =
                directory === "" || directory === "." ? "." : validateGitPath(directory);

            const repo = await getGitConnection(
                db,
                organizationId,
                source.connectionId,
                source.repositoryUrl,
                source.branch,
            );

            // The watched tree is recorded at the synced revision, so newer commits are pulled first.
            const file = await readGitFile(
                repo,
                resource.gitSource?.app ? null : source.path,
                watchPath,
            );

            if (file.revision !== source.revision)
                throw new ORPCError("CONFLICT", {
                    message: "Git has newer commits. Pull from Git before changing auto-deploy.",
                });

            const updated = await db.transaction(async (tx) => {
                const resource = await lockedComposeResource(tx, access, input);

                if (!resource.gitSource)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "This resource has no Git source.",
                    });

                const [updated] = await tx
                    .update(resources)
                    .set({
                        gitSource: {
                            ...resource.gitSource,
                            autoDeploy: input.autoDeploy,
                            watchPath,
                            // All three are at the synced revision, checked above.
                            message: file.message,
                            blob: file.blob,
                            tree: file.tree,
                        },
                    })
                    .where(eq(resources.id, resource.id))
                    .returning();

                return updated!;
            });

            // Never throws, and the toggle should not wait on the provider.
            if (input.autoDeploy && source.connectionId)
                void registerGitWebhook(
                    db,
                    organizationId,
                    source.connectionId,
                    source.repositoryUrl,
                );

            return updated;
        }),
    pushGitSource: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.push_git", "resource"))
        .use(requireAuth)
        .input(
            v.object({
                ...resourceEditInput,
                spec: gitText,
                expectedRevision: gitRevision,
                message: gitMessage,
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db, organizationId, session, resource }, input }) => {
            assertComposeSnapshot(access, resource, input);

            if (!input.expectedSource)
                throw new ORPCError("BAD_REQUEST", { message: "This resource has no Git source." });

            const source = input.expectedSource;
            assertPushable(resource.type, source.path, resource.gitSource?.app);
            assertConnected(source.connectionId);
            assertNothingHidden(access, resource, input.spec);
            // Before its comments are back, since an error may quote one.
            validateSpec(input.spec, resource.type === "manifests");

            const spec = restoreComments(access, resource, input.spec, resource.draftSpec);

            if (source.revision !== input.expectedRevision)
                throw new ORPCError("CONFLICT", {
                    message: "The Git source changed. Reload the resource before pushing.",
                });

            if (resource.type === "manifests") {
                await assertWrittenReferencesAllowed(
                    db,
                    access,
                    input.projectId,
                    referenceEnv({ type: "manifests", settings: null }, spec),
                    referenceEnv(resource, resource.draftSpec ?? resource.spec),
                    resource.id,
                );
            }

            const repo = await getGitConnection(
                db,
                organizationId,
                source.connectionId,
                source.repositoryUrl,
                source.branch,
            );

            const committed = await committedSpec(access, resource, repo);

            return db.transaction(async (tx) => {
                const resource = await lockedComposeResource(tx, access, input);

                if (!resource.gitSource)
                    throw new ORPCError("BAD_REQUEST", {
                        message: "This resource has no Git source.",
                    });

                if (resource.gitSource.revision !== input.expectedRevision)
                    throw new ORPCError("CONFLICT", {
                        message: "The Git source changed. Reload the resource before pushing.",
                    });

                // On the locked row, whose config files go along with the spec.
                assertPublishable(access, resource, committed);

                const request: Parameters<typeof pushGitFile>[1] = {
                    path: resource.gitSource.path,
                    content: spec,
                    expectedRevision: input.expectedRevision,
                    message: input.message,
                    author: { name: session.user.name, email: session.user.email },
                    watchPath: resource.gitSource.watchPath,
                    expectedTree: resource.gitSource.tree,
                };

                const active = new Set(composeConfigFiles(spec));

                const stagedFiles = Object.fromEntries(
                    Object.entries(resource.draftConfigFiles ?? {}).filter(([file]) =>
                        active.has(file),
                    ),
                );

                const configFiles = Object.entries(stagedFiles).map(([file, content]) => ({
                    path: configFilePath(resource.gitSource!.path, file),
                    content,
                }));

                if (configFiles.length > 0) request.files = configFiles;

                const result = await pushGitFile(repo, request);

                const [updated] = await tx
                    .update(resources)
                    .set({
                        draftSpec: spec,
                        // Committed config edits stay staged until a deploy ships them.
                        draftConfigFiles: Object.keys(stagedFiles).length ? stagedFiles : null,
                        gitSource: { ...resource.gitSource, ...result },
                    })
                    .where(eq(resources.id, resource.id))
                    .returning();

                return updated!;
            });
        }),
};
