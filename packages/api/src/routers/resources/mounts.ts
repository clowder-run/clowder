import { newestDeploymentFirst } from "@clowder/db/deployments";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { deployments, resourceDeploymentInputs, resources } from "@clowder/db/schema/index";
import { and, eq, ne } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure, resourceMiddleware } from "../..";
import { scope } from "../../scopes";
import { assertNothingHidden, canReadSecrets, HIDDEN_VALUE } from "../../secrets";
import { composeConfigFiles } from "@clowder/uncloud/compose";
import { getBoundGitRepository } from "../connections";
import { readComposeConfigFiles } from "../../resources/deployment";
import {
    addVolume,
    attachVolume,
    ComposeVolumeError,
    detachVolume,
    NAMED_VOLUME,
    nextVolumeName,
    remountVolume,
    removeVolume,
} from "@clowder/uncloud/compose-volumes";
import {
    addConfig,
    attachConfig,
    ComposeConfigError,
    detachConfig,
    nextConfigName,
    removeConfig,
    setConfigContent,
    updateConfigMount,
} from "@clowder/uncloud/compose-configs";
import { fileModeInput, mountPathInput, volumePathInput } from "@clowder/uncloud/mount-input";

// A name or path already in the Compose file, which sets no limits of its own: looking it up either
// finds it or answers that it isn't there. Only names Clowder writes are limited.
const existing = v.pipe(v.string(), v.minLength(1));

const newName = v.pipe(
    v.string(),
    v.maxLength(63, "Use at most 63 characters."),
    v.regex(NAMED_VOLUME, "Names use letters, digits, dots, hyphens and underscores."),
);

const volumeInput = {
    projectId: v.pipe(v.string(), v.uuid()),
    resourceId: v.pipe(v.string(), v.uuid()),
    volume: existing,
};

const newVolumeInput = {
    projectId: v.pipe(v.string(), v.uuid()),
    resourceId: v.pipe(v.string(), v.uuid()),
    // Left out, the volume is named after its service, like Railway's `redis-volume`.
    volume: v.optional(newName),
};

const volumeMountInput = { service: existing, target: volumePathInput };

const configMountInput = { service: existing, target: mountPathInput };

const configInput = {
    projectId: v.pipe(v.string(), v.uuid()),
    resourceId: v.pipe(v.string(), v.uuid()),
    config: existing,
};

// A Git config file, by its `configs.*.file` path as written in Compose.
const configFileInput = {
    projectId: v.pipe(v.string(), v.uuid()),
    resourceId: v.pipe(v.string(), v.uuid()),
    file: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
};

/** Rewrites a resource's Compose draft under a row lock, the way the other canvas edits do. */
function editComposeDraft(
    db: Pick<Database, "transaction">,
    resourceId: string,
    edit: (compose: string) => string,
) {
    return db.transaction(async (tx) => {
        const [resource] = await tx
            .select()
            .from(resources)
            .where(eq(resources.id, resourceId))
            .for("update");

        const compose = resource?.draftSpec?.trim() ? resource.draftSpec : resource?.spec;

        if (!resource || !compose?.trim())
            throw new ORPCError("BAD_REQUEST", {
                message: "Only Compose resources have volumes and configs.",
            });

        try {
            await tx
                .update(resources)
                .set({ draftSpec: edit(compose) })
                .where(eq(resources.id, resourceId));
        } catch (error) {
            if (error instanceof ComposeVolumeError || error instanceof ComposeConfigError)
                throw new ORPCError("BAD_REQUEST", { message: error.message });

            throw error;
        }

        return { id: resourceId };
    });
}

/** A `configs.*.file` of a Git-backed resource's draft, read from its synced commit. */
async function readGitConfigFile(
    db: Database,
    organizationId: string,
    resource: typeof resources.$inferSelect,
    file: string,
) {
    const { gitSource: source, gitConnectionId: connectionId } = resource;
    const compose = resource.draftSpec ?? resource.spec ?? "";

    if (!source)
        throw new ORPCError("BAD_REQUEST", { message: "This resource has no Git source." });

    if (!composeConfigFiles(compose).includes(file))
        throw new ORPCError("NOT_FOUND", { message: `No config reads ${file}.` });

    const repo = await getBoundGitRepository(
        db,
        organizationId,
        connectionId,
        source.repositoryUrl,
        source.branch,
    );

    const contents = await readComposeConfigFiles(repo, source, compose);

    return contents[file] ?? "";
}

export const resourceMountsRouter = {
    // Volumes are Compose edits: they stage in the draft like any other change and ship on deploy.
    addVolume: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.add_volume", "resource", ["volume", "service"]))
        .input(v.object({ ...newVolumeInput, ...volumeMountInput }))
        .use(resourceMiddleware)
        .handler(async ({ context: { db }, input }) => {
            let volume = input.volume ?? "";

            await editComposeDraft(db, input.resourceId, (compose) => {
                volume ||= nextVolumeName(compose, input.service);

                return addVolume(compose, volume, input.service, input.target);
            });

            return { id: input.resourceId, volume };
        }),

    updateVolumeMount: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_volume", "resource", ["volume", "service"]))
        .input(
            v.object({
                ...volumeInput,
                ...volumeMountInput,
                // The path it is mounted at now, when the service mounts it at several.
                from: v.optional(v.string()),
            }),
        )
        .use(resourceMiddleware)
        .handler(({ context: { db }, input }) =>
            editComposeDraft(db, input.resourceId, (compose) =>
                remountVolume(compose, input.volume, input.service, input.target, input.from),
            ),
        ),

    attachVolume: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.attach_volume", "resource", ["volume", "service"]))
        .input(v.object({ ...volumeInput, ...volumeMountInput }))
        .use(resourceMiddleware)
        .handler(({ context: { db }, input }) =>
            editComposeDraft(db, input.resourceId, (compose) =>
                attachVolume(compose, input.volume, input.service, input.target),
            ),
        ),

    detachVolume: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.detach_volume", "resource", ["volume", "service"]))
        .input(v.object({ ...volumeInput, service: existing }))
        .use(resourceMiddleware)
        .handler(({ context: { db }, input }) =>
            editComposeDraft(db, input.resourceId, (compose) =>
                detachVolume(compose, input.volume, input.service),
            ),
        ),

    deleteVolume: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.delete_volume", "resource", ["volume"]))
        .input(v.object(volumeInput))
        .use(resourceMiddleware)
        .handler(({ context: { db }, input }) =>
            editComposeDraft(db, input.resourceId, (compose) =>
                removeVolume(compose, input.volume),
            ),
        ),

    // Configs stage in the draft like volumes; new ones are inline `content:`, even with Git.
    addConfig: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.add_config", "resource", ["config", "service"]))
        .input(
            v.object({
                ...configInput,
                // Left out, the config is named after the file it mounts as.
                config: v.optional(newName),
                ...configMountInput,
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { db }, input }) => {
            let config = input.config ?? "";

            await editComposeDraft(db, input.resourceId, (compose) => {
                config ||= nextConfigName(compose, input.target);

                return addConfig(compose, config, input.service, input.target);
            });

            return { id: input.resourceId, config };
        }),

    attachConfig: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.attach_config", "resource", ["config", "service"]))
        .input(v.object({ ...configInput, ...configMountInput }))
        .use(resourceMiddleware)
        .handler(({ context: { db }, input }) =>
            editComposeDraft(db, input.resourceId, (compose) =>
                attachConfig(compose, input.config, input.service, input.target),
            ),
        ),

    updateConfigMount: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_config", "resource", ["config", "service"]))
        .input(
            v.object({
                ...configInput,
                service: existing,
                // Left out, each stays as the Compose file has it, however it's written there.
                target: v.optional(mountPathInput),
                // Octal, like 0444; empty leaves the container's default.
                mode: v.optional(fileModeInput),
            }),
        )
        .use(resourceMiddleware)
        .handler(({ context: { db }, input }) =>
            editComposeDraft(db, input.resourceId, (compose) =>
                updateConfigMount(compose, input.config, input.service, input.target, input.mode),
            ),
        ),

    detachConfig: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.detach_config", "resource", ["config", "service"]))
        .input(v.object({ ...configInput, service: existing }))
        .use(resourceMiddleware)
        .handler(({ context: { db }, input }) =>
            editComposeDraft(db, input.resourceId, (compose) =>
                detachConfig(compose, input.config, input.service),
            ),
        ),

    deleteConfig: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.delete_config", "resource", ["config"]))
        .input(v.object(configInput))
        .use(resourceMiddleware)
        .handler(({ context: { db }, input }) =>
            editComposeDraft(db, input.resourceId, (compose) =>
                removeConfig(compose, input.config),
            ),
        ),

    updateConfigContent: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_config", "resource", ["config"]))
        .input(v.object({ ...configInput, content: v.pipe(v.string(), v.maxLength(1024 * 1024)) }))
        .use(resourceMiddleware)
        .handler(({ context: { access, db, resource }, input }) => {
            assertNothingHidden(access, resource, input.content);

            return editComposeDraft(db, input.resourceId, (compose) =>
                setConfigContent(compose, input.config, input.content),
            );
        }),

    // A Git config file: its staged edit if there is one, and what the branch has.
    // The files services read their configuration from often hold passwords, so they're hidden whole.
    readConfigFile: organizationProcedure
        .meta(scope("resources", "read"))
        .input(v.object(configFileInput))
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db, organizationId, resource }, input }) => {
            const original = await readGitConfigFile(db, organizationId, resource, input.file);
            const draft = resource.draftConfigFiles?.[input.file];
            const readable = canReadSecrets(access, resource);

            return {
                content: readable ? (draft ?? original) : HIDDEN_VALUE,
                original: readable ? original : HIDDEN_VALUE,
                edited: draft !== undefined && draft !== original,
            };
        }),

    // Stages an edit of a Git config file; the next deploy ships it, and commits it on request.
    // Content matching the branch, or null, drops the edit.
    updateConfigFile: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_config", "resource", ["file"]))
        .input(
            v.object({
                ...configFileInput,
                content: v.nullable(v.pipe(v.string(), v.maxLength(1024 * 1024))),
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db, organizationId, resource }, input }) => {
            assertNothingHidden(access, resource, input.content ?? "");

            // Read before the row lock: it fetches the branch.
            const original = await readGitConfigFile(db, organizationId, resource, input.file);

            return db.transaction(async (tx) => {
                const [locked] = await tx
                    .select()
                    .from(resources)
                    .where(eq(resources.id, resource.id))
                    .for("update");

                // `original` was read from the source and Compose before the lock; both must still hold.
                if (
                    !locked?.gitSource ||
                    locked.gitConnectionId !== resource.gitConnectionId ||
                    !isDeepStrictEqual(locked.gitSource, resource.gitSource) ||
                    !composeConfigFiles(locked.draftSpec ?? locked.spec ?? "").includes(input.file)
                )
                    throw new ORPCError("CONFLICT", {
                        message: "The Git source changed. Reload the resource.",
                    });

                const [shipped] = await tx
                    .select({ configFiles: resourceDeploymentInputs.configFiles })
                    .from(deployments)
                    .innerJoin(
                        resourceDeploymentInputs,
                        eq(resourceDeploymentInputs.deploymentId, deployments.id),
                    )
                    .where(
                        and(
                            eq(deployments.resourceId, resource.id),
                            eq(deployments.name, "DeployResource"),
                            ne(deployments.status, "cancelled"),
                        ),
                    )
                    .orderBy(newestDeploymentFirst)
                    .limit(1);

                const { [input.file]: _previous, ...rest } = locked.draftConfigFiles ?? {};

                // Reverting a deployed override must stage the branch version so the next deploy restores it.
                const deployed = shipped?.configFiles?.[input.file];
                const keepRevert = deployed !== undefined && deployed !== original;

                let files = rest;

                if (input.content === null || input.content === original) {
                    if (keepRevert) files = { ...rest, [input.file]: original };
                } else {
                    files = { ...rest, [input.file]: input.content };
                }

                await tx
                    .update(resources)
                    .set({ draftConfigFiles: Object.keys(files).length ? files : null })
                    .where(eq(resources.id, resource.id));

                return { id: resource.id };
            });
        }),
};
