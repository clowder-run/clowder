import { newestDeploymentFirst } from "@clowder/db/deployments";
import { ORPCError } from "@orpc/server";
import { dbOnClient, type Database } from "@clowder/db";
import { openAdvisoryLock } from "@clowder/db/advisory-lock";
import {
    clusters,
    deployments,
    projects,
    resources,
    sandboxes,
    sandboxImages,
    type SandboxStatus,
    volumes,
} from "@clowder/db/schema/index";
import { unwrap } from "@clowder/uncloud";
import { sandboxLock, sandboxSpec } from "@clowder/uncloud/sandbox";
import {
    getSandboxWork,
    queueSandboxDeployment,
    sandboxServiceName,
    setSandboxRunningState,
    type SandboxDeploymentName,
} from "@clowder/db/sandboxes";
import { enqueueSandboxJob } from "@clowder/workflows/runtime";
import { deleteEmptyGroups } from "@clowder/db/groups";
import { resourceSlug } from "@clowder/db/slug";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { TransactionRollbackError } from "drizzle-orm/errors";
import { randomBytes, randomUUID } from "node:crypto";
import * as v from "valibot";

import { audit } from "../audit";
import { organizationProcedure, readyCluster, uncloudClient } from "..";
import { assertEnvironmentAccess, assertScope, hasScopeIn, scope, type Access } from "../scopes";
import { parseImageReference } from "@clowder/config/image-reference";
import { pinImageDigest } from "../registry";
import { environmentIdInput, projectEnvironment } from "../environments";
import { assertProjectVisible, editableProject } from "./resources/access";

const id = v.pipe(v.string(), v.uuid());

// Uncloud's service name rule, leaving room for the `sandbox-` prefix on its service and volume.
export const sandboxSlug = v.pipe(
    v.string(),
    v.trim(),
    v.maxLength(55),
    v.regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/u, "Use lowercase letters, digits and hyphens."),
);

export const sandboxImageReference = v.pipe(
    v.string(),
    v.trim(),
    v.maxLength(255),
    v.check((value) => parseImageReference(value) !== null, "Enter a valid image reference."),
);

const SSH_KEY =
    /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}(?: [^\r\n]*)?$/u;

// One public key per line, as in `authorized_keys`; blank lines are dropped.
export const sandboxAuthorizedKeys = v.pipe(
    v.string(),
    v.maxLength(16_384),
    v.transform((value) =>
        value
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean)
            .join("\n"),
    ),
    v.check(
        (value) => value.split("\n").every((line) => SSH_KEY.test(line)),
        "Enter OpenSSH public keys, one per line.",
    ),
);

export const sandboxPassword = v.pipe(
    v.string(),
    v.minLength(8),
    v.maxLength(256),
    v.regex(/^[^\p{Cc}]+$/u, "The password can't contain control characters."),
);

// A runtime registered with Docker on the machines, such as `kata` or `io.containerd.kata.v2`.
export const runtimeName = v.pipe(
    v.string(),
    v.trim(),
    v.maxLength(128),
    v.regex(/^(?:[A-Za-z0-9][A-Za-z0-9_.-]*)?$/u, "Enter a runtime name like kata or runsc."),
);

const RESERVED_SANDBOX_ENV = new Set(["SSH_AUTHORIZED_KEYS", "SANDBOX_PASSWORD"]);

const sandboxEnvKey = v.pipe(
    v.string(),
    v.regex(
        /^[A-Za-z_][A-Za-z0-9_]*$/u,
        "Environment variable names must use letters, digits and underscores.",
    ),
    v.check(
        (key) => !RESERVED_SANDBOX_ENV.has(key),
        "SSH_AUTHORIZED_KEYS and SANDBOX_PASSWORD are managed by Clowder.",
    ),
);

export const sandboxEnv = v.pipe(
    v.record(sandboxEnvKey, v.pipe(v.string(), v.maxLength(16_384))),
    v.check(
        (record) => Object.keys(record).length <= 100,
        "At most 100 environment variables are allowed.",
    ),
);

export const sandboxCpus = v.pipe(v.number(), v.finite(), v.minValue(0.1), v.maxValue(128));

export const sandboxMemory = v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^\d+(?:[bkmg]i?)?$/iu, "Enter a memory limit like 512m or 2g."),
);

// 1 minute to 30 days.
export const sandboxTtlSeconds = v.pipe(
    v.number(),
    v.integer(),
    v.minValue(60),
    v.maxValue(30 * 24 * 60 * 60),
);

const containerSchema = v.object({
    Id: v.string(),
    State: v.optional(v.object({ Running: v.optional(v.boolean()) })),
});

function generateSandboxSlug() {
    return `sb-${randomBytes(6).toString("hex")}`;
}

// Wraps `command` with optional `cwd`, `env`, and an in-container deadline using positional
// arguments so there is no shell injection and processes are terminated (SIGTERM then SIGKILL)
// even in minimal images without coreutils `timeout`.
function buildExecCommand(
    command: string[],
    cwd: string | undefined,
    env: Record<string, string> | undefined,
    timeoutSeconds: number,
) {
    const entries = env ? Object.entries(env) : [];

    const base = entries.length
        ? ["env", "--", ...entries.map(([key, value]) => `${key}=${value}`), ...command]
        : command;

    const withCwd = cwd ? ["sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", cwd, ...base] : base;

    return [
        "sh",
        "-c",
        [
            't="$1"; shift;',
            'if command -v timeout >/dev/null 2>&1; then exec timeout -k 2 "$t" "$@"; fi;',
            'exec 3<&0; set -m 2>/dev/null || true; "$@" <&3 3<&- & pid=$!; exec 3<&-;',
            '(sp=""; trap \'kill "$sp" 2>/dev/null; exit 0\' TERM;',
            'sleep "$t" & sp=$!; wait "$sp" || exit 0;',
            'kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || exit 0;',
            'sleep 2 & sp=$!; wait "$sp" || exit 0;',
            'kill -KILL -- -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null) </dev/null >/dev/null 2>&1 & w=$!;',
            'wait "$pid"; rc=$?; kill -TERM "$w" 2>/dev/null; wait "$w" 2>/dev/null; exit "$rc"',
        ].join(" "),
        "sh",
        String(timeoutSeconds),
        ...withCwd,
    ];
}

/** Offered to every organization before its own images; it has no row, so it can't be removed. */
export const BUILT_IN_IMAGE = {
    id: "debian",
    provider: "uncloud",
    image: "debian:stable-slim",
} as const;

// Outside the ports services usually take, like Kubernetes NodePorts.
const SSH_PORTS = { first: 30000, last: 32767 };

// Each pick can lose to a concurrent create; a few rounds settle it.
const PORT_ATTEMPTS = 5;

const resourceInput = { projectId: id, resourceId: id };

// Everything about a sandbox except its password and custom env secrets.
const sandboxColumns = {
    resourceId: sandboxes.resourceId,
    projectId: resources.projectId,
    environmentId: resources.environmentId,
    slug: sandboxes.slug,
    provider: sandboxes.provider,
    clusterId: sandboxes.clusterId,
    clusterName: clusters.name,
    machine: sandboxes.machine,
    sshPort: sandboxes.sshPort,
    sshHost: sandboxes.sshHost,
    volumeId: sandboxes.volumeId,
    image: sandboxes.image,
    status: sandboxes.status,
    authorizedKeys: sandboxes.authorizedKeys,
    hasPassword: sql<boolean>`${sandboxes.password} is not null`,
    runtime: sandboxes.runtime,
    cpus: sandboxes.cpus,
    memory: sandboxes.memory,
    ephemeral: sandboxes.ephemeral,
    expiresAt: sandboxes.expiresAt,
    createdAt: sandboxes.createdAt,
};

async function getSandbox(
    db: Pick<Database, "select">,
    organizationId: string,
    projectId: string,
    resourceId: string,
    access: Access,
) {
    const [sandbox] = await db
        .select(sandboxColumns)
        .from(sandboxes)
        .innerJoin(resources, eq(resources.id, sandboxes.resourceId))
        .leftJoin(clusters, eq(sandboxes.clusterId, clusters.id))
        .where(
            and(
                eq(sandboxes.resourceId, resourceId),
                eq(resources.projectId, projectId),
                eq(sandboxes.organizationId, organizationId),
            ),
        )
        .limit(1);

    if (!sandbox) throw new ORPCError("NOT_FOUND", { message: "Sandbox not found." });

    assertEnvironmentAccess(access, sandbox.projectId, sandbox.environmentId);

    return sandbox;
}

export type SandboxSummary = Awaited<ReturnType<typeof getSandbox>>;

// The volume to reuse: one on the same cluster that stands on the canvas as a card, mounted by nothing.
async function getFreeVolume(db: Database, clusterId: string, volumeId: string, access: Access) {
    const [volume] = await db
        .select({
            id: volumes.id,
            machine: volumes.machine,
            card: volumes.resourceId,
            cardProjectId: resources.projectId,
            cardEnvironmentId: resources.environmentId,
        })
        .from(volumes)
        .leftJoin(resources, eq(resources.id, volumes.resourceId))
        .where(and(eq(volumes.id, volumeId), eq(volumes.clusterId, clusterId)))
        .limit(1);

    if (!volume) throw new ORPCError("NOT_FOUND", { message: "Volume not found on this cluster." });

    if (!volume.card || !volume.cardProjectId || !volume.cardEnvironmentId)
        throw new ORPCError("CONFLICT", { message: "Another sandbox is using this volume." });

    // Mounting a volume claims its card and hands over its data, which takes volumes:write.
    assertEnvironmentAccess(access, volume.cardProjectId, volume.cardEnvironmentId);

    if (
        !hasScopeIn(
            access,
            { domain: "volumes", action: "write" },
            { projectId: volume.cardProjectId, environmentId: volume.cardEnvironmentId },
        )
    )
        throw new ORPCError("FORBIDDEN", {
            message: "Mounting a volume needs the volumes:write permission.",
        });

    return { ...volume, card: volume.card, cardProjectId: volume.cardProjectId };
}

// A destroyed sandbox frees its name, but its volume stays under that name until it's reused,
// which is when it's `reusedVolumeId`.
async function assertSlugFree(
    db: Database,
    organizationId: string,
    clusterId: string,
    value: string,
    reusedVolumeId: string | undefined,
) {
    const [taken] = await db
        .select({ resourceId: sandboxes.resourceId })
        .from(sandboxes)
        .where(and(eq(sandboxes.organizationId, organizationId), eq(sandboxes.slug, value)))
        .limit(1);

    if (taken) throw new ORPCError("CONFLICT", { message: "That name is taken." });

    const [kept] = await db
        .select({ id: volumes.id })
        .from(volumes)
        .where(
            and(
                eq(volumes.clusterId, clusterId),
                eq(volumes.name, `${sandboxServiceName(value)}-data`),
            ),
        )
        .limit(1);

    if (kept && kept.id !== reusedVolumeId)
        throw new ORPCError("CONFLICT", {
            message:
                "An earlier sandbox's volume has that name. Pick it as the volume, or another name.",
        });
}

async function freeSshPort(db: Database, clusterId: string) {
    const rows = await db
        .select({ port: sandboxes.sshPort })
        .from(sandboxes)
        .where(eq(sandboxes.clusterId, clusterId));

    const taken = new Set(rows.map((row) => row.port));

    for (let port = SSH_PORTS.first; port <= SSH_PORTS.last; port++) {
        if (!taken.has(port)) return port;
    }

    throw new ORPCError("PRECONDITION_FAILED", {
        message: "This cluster has no SSH ports left. Destroy a sandbox first.",
    });
}

// Moves the sandbox on from one of `from` and queues the deployment that does the work.
async function request(
    db: Database,
    organizationId: string,
    projectId: string,
    resourceId: string,
    from: SandboxStatus[],
    name: SandboxDeploymentName,
    changes: Pick<Partial<typeof sandboxes.$inferInsert>, "cpus" | "memory" | "ephemeral">,
    access: Access,
) {
    const sandbox = await getSandbox(db, organizationId, projectId, resourceId, access);

    const deploymentId = await db.transaction(async (tx) => {
        const [moved] = await tx
            .update(sandboxes)
            .set({
                ...changes,
                status: name === "ProvisionSandbox" ? "provisioning" : "destroying",
            })
            .where(and(eq(sandboxes.resourceId, resourceId), inArray(sandboxes.status, from)))
            .returning({ clusterId: sandboxes.clusterId });

        if (!moved?.clusterId) return null;

        // The destroy is underway, so the canvas no longer counts it as a change to apply.
        if (name === "DestroySandbox")
            await tx
                .update(resources)
                .set({ pendingDelete: false })
                .where(eq(resources.id, resourceId));

        return queueSandboxDeployment(tx, resourceId, moved.clusterId, name);
    });

    if (!deploymentId)
        throw new ORPCError("CONFLICT", { message: `This sandbox is ${sandbox.status}.` });

    await enqueueSandboxJob(deploymentId, name).catch(() => {});

    return { deploymentId };
}

async function latestAttempt(db: Database, resourceId: string) {
    const [latest] = await db
        .select({ name: deployments.name })
        .from(deployments)
        .where(eq(deployments.resourceId, resourceId))
        .orderBy(newestDeploymentFirst)
        .limit(1);

    return latest?.name;
}

const imagesRouter = {
    list: organizationProcedure
        .meta(scope("sandboxes", "read"))
        .handler(async ({ context: { db, organizationId } }) => {
            const added = await db
                .select({
                    id: sandboxImages.id,
                    provider: sandboxImages.provider,
                    image: sandboxImages.image,
                })
                .from(sandboxImages)
                .where(eq(sandboxImages.organizationId, organizationId))
                .orderBy(asc(sandboxImages.provider), asc(sandboxImages.image));

            return [
                { ...BUILT_IN_IMAGE, builtIn: true },
                ...added.map((image) => ({ ...image, builtIn: false })),
            ];
        }),
    create: organizationProcedure
        .meta(scope("sandboxes", "write", { orgWideOnly: true }))
        .meta(audit("sandbox_image.create", "sandbox_image"))
        .input(v.object({ provider: v.picklist(["uncloud"]), image: sandboxImageReference }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [created] = await db
                .insert(sandboxImages)
                .values({ id: randomUUID(), organizationId, ...input })
                .onConflictDoNothing()
                .returning({ id: sandboxImages.id });

            if (!created)
                throw new ORPCError("CONFLICT", { message: "This image is already added." });

            return created;
        }),
    // Sandboxes keep a copy of their image, so removing one never touches them.
    remove: organizationProcedure
        .meta(scope("sandboxes", "write", { orgWideOnly: true }))
        .meta(audit("sandbox_image.delete", "sandbox_image"))
        .input(v.object({ imageId: id }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [removed] = await db
                .delete(sandboxImages)
                .where(
                    and(
                        eq(sandboxImages.id, input.imageId),
                        eq(sandboxImages.organizationId, organizationId),
                    ),
                )
                .returning({ id: sandboxImages.id });

            if (!removed) throw new ORPCError("NOT_FOUND", { message: "Image not found." });
        }),
};

export const sandboxesRouter = {
    images: imagesRouter,
    list: organizationProcedure
        .meta(scope("sandboxes", "read"))
        .input(v.object({ projectId: id, environmentId: environmentIdInput }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            await assertProjectVisible(db, organizationId, input.projectId);

            const environmentId = await projectEnvironment(
                db,
                input.projectId,
                input.environmentId,
            );

            assertEnvironmentAccess(access, input.projectId, environmentId);

            return db
                .select(sandboxColumns)
                .from(sandboxes)
                .innerJoin(resources, eq(resources.id, sandboxes.resourceId))
                .leftJoin(clusters, eq(sandboxes.clusterId, clusters.id))
                .where(
                    and(
                        eq(resources.projectId, input.projectId),
                        eq(resources.environmentId, environmentId),
                        eq(sandboxes.organizationId, organizationId),
                    ),
                )
                .orderBy(desc(sandboxes.createdAt));
        }),
    get: organizationProcedure
        .meta(scope("sandboxes", "read"))
        .input(v.object(resourceInput))
        .handler(({ context: { access, db, organizationId }, input }) =>
            getSandbox(db, organizationId, input.projectId, input.resourceId, access),
        ),
    // What its next deploy would run, for the panel's `?showcompose=true` tab.
    compose: organizationProcedure
        .meta(scope("sandboxes", "read"))
        .input(v.object(resourceInput))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            await getSandbox(db, organizationId, input.projectId, input.resourceId, access);

            const work = await getSandboxWork(db, input.resourceId);

            return {
                compose: work?.volume ? sandboxSpec(work.sandbox, work.volume.name) : null,
            };
        }),
    // Separate from `get` so the secret is only fetched when someone asks to see it.
    password: organizationProcedure
        .meta(scope("sandboxes", "write"))
        .meta(audit("sandbox.reveal_password", "resource"))
        .input(v.object(resourceInput))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            await getSandbox(db, organizationId, input.projectId, input.resourceId, access);

            const [row] = await db
                .select({ password: sandboxes.password })
                .from(sandboxes)
                .where(eq(sandboxes.resourceId, input.resourceId));

            return { password: row?.password ?? null };
        }),
    create: organizationProcedure
        .meta(scope("sandboxes", "write"))
        .meta(audit("sandbox.create", "resource"))
        .input(
            v.pipe(
                v.object({
                    projectId: id,
                    environmentId: environmentIdInput,
                    slug: v.optional(sandboxSlug),
                    clusterId: v.optional(id),
                    machine: v.optional(
                        v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(63)),
                    ),
                    imageId: v.optional(v.union([v.literal(BUILT_IN_IMAGE.id), id])),
                    image: v.optional(sandboxImageReference),
                    // A volume left by a destroyed sandbox; omitted creates a new one.
                    volumeId: v.optional(id),
                    authorizedKeys: v.optional(sandboxAuthorizedKeys),
                    password: v.optional(sandboxPassword),
                    runtime: v.optional(runtimeName),
                    env: v.optional(sandboxEnv),
                    cpus: v.optional(sandboxCpus),
                    memory: v.optional(sandboxMemory),
                    ephemeral: v.optional(v.boolean()),
                    ttlSeconds: v.optional(sandboxTtlSeconds),
                }),
                v.check(
                    (input) => Boolean(input.authorizedKeys || input.password),
                    "Add an SSH public key or a password.",
                ),
            ),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const [project] = await editableProject(db, organizationId, input.projectId);

            if (!project) throw new ORPCError("NOT_FOUND", { message: "Project not found." });

            const [projectRow] = await db
                .select({ clusterId: projects.clusterId })
                .from(projects)
                .where(eq(projects.id, project.id))
                .limit(1);

            const clusterId = input.clusterId ?? projectRow!.clusterId;

            // Project access alone must not run containers on the organization's other clusters.
            if (clusterId !== projectRow!.clusterId)
                assertScope(access.grants, { domain: "clusters", action: "read" });

            // Validates ownership, setup completion, and that it is an Uncloud cluster.
            const cluster = await readyCluster(db, organizationId, clusterId);
            uncloudClient(cluster);

            const environmentId = await projectEnvironment(db, project.id, input.environmentId);
            assertEnvironmentAccess(access, project.id, environmentId);

            let chosenImage: string;

            if (input.image) {
                chosenImage = input.image;
            } else if (!input.imageId || input.imageId === BUILT_IN_IMAGE.id) {
                chosenImage = BUILT_IN_IMAGE.image;
            } else {
                const [foundImage] = await db
                    .select({ image: sandboxImages.image })
                    .from(sandboxImages)
                    .where(
                        and(
                            eq(sandboxImages.id, input.imageId),
                            eq(sandboxImages.organizationId, organizationId),
                            eq(sandboxImages.provider, "uncloud"),
                        ),
                    )
                    .limit(1);

                if (!foundImage) throw new ORPCError("NOT_FOUND", { message: "Image not found." });

                chosenImage = foundImage.image;
            }

            const volume = input.volumeId
                ? await getFreeVolume(db, clusterId, input.volumeId, access)
                : null;

            // Uncloud volumes live on one machine, so a reused one decides where the sandbox runs.
            if (volume?.machine && input.machine && volume.machine !== input.machine)
                throw new ORPCError("BAD_REQUEST", {
                    message: `This volume is on ${volume.machine}; pick that machine or none.`,
                });

            const sandboxName = input.slug ?? generateSandboxSlug();

            const check = () =>
                assertSlugFree(db, organizationId, clusterId, sandboxName, volume?.id).then(() =>
                    volume ? getFreeVolume(db, clusterId, volume.id, access) : null,
                );

            await check();

            const image = await pinImageDigest(chosenImage).catch((error) => {
                throw new ORPCError("BAD_GATEWAY", {
                    message:
                        error instanceof Error ? error.message : "The registry is unreachable.",
                });
            });

            const resourceId = randomUUID();

            const envJson =
                input.env && Object.keys(input.env).length ? JSON.stringify(input.env) : null;

            const expiresAt =
                input.ttlSeconds === undefined
                    ? null
                    : new Date(Date.now() + input.ttlSeconds * 1000);

            for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
                const sshPort = await freeSshPort(db, clusterId);

                try {
                    const deploymentId = await db.transaction(async (tx) => {
                        const volumeId = volume?.id ?? randomUUID();

                        await tx.insert(resources).values({
                            id: resourceId,
                            name: sandboxName,
                            slug: resourceSlug(sandboxName),
                            type: "sandbox",
                            projectId: project.id,
                            environmentId,
                        });

                        // Losing a race for the slug, port or volume inserts nothing.
                        if (!volume) {
                            const [added] = await tx
                                .insert(volumes)
                                .values({
                                    id: volumeId,
                                    clusterId,
                                    name: `${sandboxServiceName(sandboxName)}-data`,
                                })
                                .onConflictDoNothing()
                                .returning({ id: volumes.id });

                            if (!added) tx.rollback();
                        } else {
                            // Taking its card off the canvas claims the volume; a lost race finds it gone.
                            const [claimed] = await tx
                                .update(volumes)
                                .set({ resourceId: null })
                                .where(
                                    and(
                                        eq(volumes.id, volume.id),
                                        eq(volumes.resourceId, volume.card),
                                    ),
                                )
                                .returning({ id: volumes.id });

                            if (!claimed) tx.rollback();

                            await tx.delete(resources).where(eq(resources.id, volume.card));
                            await deleteEmptyGroups(tx, [volume.cardProjectId]);
                        }

                        const [created] = await tx
                            .insert(sandboxes)
                            .values({
                                resourceId,
                                organizationId,
                                slug: sandboxName,
                                provider: "uncloud",
                                clusterId,
                                machine: input.machine ?? volume?.machine ?? null,
                                sshPort,
                                volumeId,
                                image,
                                authorizedKeys: input.authorizedKeys || null,
                                password: input.password ?? null,
                                runtime: input.runtime || null,
                                env: envJson,
                                cpus: input.cpus ?? null,
                                memory: input.memory ?? null,
                                ephemeral: input.ephemeral ?? false,
                                expiresAt,
                            })
                            .onConflictDoNothing()
                            .returning({ resourceId: sandboxes.resourceId });

                        if (!created) tx.rollback();

                        return queueSandboxDeployment(
                            tx,
                            resourceId,
                            clusterId,
                            "ProvisionSandbox",
                        );
                    });

                    await enqueueSandboxJob(deploymentId, "ProvisionSandbox").catch(() => {});

                    return { id: resourceId, slug: sandboxName, sshPort, deploymentId };
                } catch (error) {
                    if (!(error instanceof TransactionRollbackError)) throw error;
                }

                // Report a lost name or volume instead of retrying a port that was never the problem.
                await check();
            }

            throw new ORPCError("CONFLICT", {
                message: "Other sandboxes are taking this cluster's SSH ports. Try again.",
            });
        }),
    exec: organizationProcedure
        .meta(scope("sandboxes", "exec"))
        .meta(audit("sandbox.exec", "resource"))
        .input(
            v.object({
                ...resourceInput,
                command: v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(256)),
                stdin: v.optional(v.pipe(v.string(), v.maxLength(1_048_576))),
                cwd: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(4096))),
                env: v.optional(sandboxEnv),
                timeoutSeconds: v.optional(
                    v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(300)),
                ),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const sandbox = await getSandbox(
                db,
                organizationId,
                input.projectId,
                input.resourceId,
                access,
            );

            if (sandbox.status !== "running")
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "The sandbox isn't running.",
                });

            if (!sandbox.clusterId)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "This sandbox has no Uncloud cluster.",
                });

            const cluster = await readyCluster(db, organizationId, sandbox.clusterId);
            const uc = uncloudClient(cluster);
            const service = sandboxServiceName(sandbox.slug);
            const timeoutSeconds = input.timeoutSeconds ?? 60;
            // Give the sidecar and in-container timeout a short grace window to return cleanly.
            const signal = AbortSignal.timeout((timeoutSeconds + 10) * 1000);

            let containerId: string | undefined;

            try {
                const { containers } = await unwrap(
                    uc.GET("/api/v1/services/{id}", { params: { path: { id: service } }, signal }),
                );

                const running = containers
                    .map(({ container }) => v.parse(containerSchema, container))
                    .find(({ State }) => State?.Running);

                containerId = running?.Id;
            } catch (error) {
                throw new ORPCError("BAD_GATEWAY", {
                    message:
                        error instanceof Error
                            ? `Couldn't inspect the sandbox: ${error.message}`
                            : "Couldn't reach the cluster's sidecar.",
                });
            }

            if (!containerId)
                throw new ORPCError("PRECONDITION_FAILED", {
                    message: "The sandbox container isn't running.",
                });

            try {
                return await unwrap(
                    uc.POST("/api/v1/services/{id}/containers/{container}/exec", {
                        params: { path: { id: service, container: containerId } },
                        body: {
                            command: buildExecCommand(
                                input.command,
                                input.cwd,
                                input.env,
                                timeoutSeconds,
                            ),
                            stdin: input.stdin,
                            timeoutSeconds,
                        },
                        signal,
                    }),
                );
            } catch (error) {
                throw new ORPCError("BAD_GATEWAY", {
                    message:
                        error instanceof Error
                            ? `Command failed to execute: ${error.message}`
                            : "Couldn't run the command on the cluster.",
                });
            }
        }),
    setRunning: organizationProcedure
        .meta(scope("sandboxes", "write"))
        .meta(audit("sandbox.set_running", "resource", ["running"]))
        .input(v.object({ ...resourceInput, running: v.boolean() }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            // Fast ownership check before taking a dedicated lock connection.
            await getSandbox(db, organizationId, input.projectId, input.resourceId, access);

            const lock = await openAdvisoryLock(db, sandboxLock(input.resourceId));

            try {
                if (!(await lock.tryAcquire()))
                    throw new ORPCError("CONFLICT", {
                        message: "Another operation is already running on this sandbox.",
                    });

                // Run all queries on the connection already holding the lock so parallel requests
                // can never exhaust the pool waiting for a second connection.
                const lockedDb = dbOnClient(lock.client);

                // Re-read under the same advisory lock DestroySandbox waits on, so a concurrent
                // destroy cannot finish and free the slug before the sidecar call completes.
                const sandbox = await getSandbox(
                    lockedDb,
                    organizationId,
                    input.projectId,
                    input.resourceId,
                    access,
                );

                const expected = input.running ? "stopped" : "running";

                if (sandbox.status !== expected)
                    throw new ORPCError("CONFLICT", {
                        message: `This sandbox is ${sandbox.status}.`,
                    });

                if (!sandbox.clusterId)
                    throw new ORPCError("PRECONDITION_FAILED", {
                        message: "This sandbox has no Uncloud cluster.",
                    });

                const cluster = await readyCluster(lockedDb, organizationId, sandbox.clusterId);
                const uc = uncloudClient(cluster);
                const service = sandboxServiceName(sandbox.slug);
                const signal = AbortSignal.timeout(30_000);

                try {
                    if (input.running)
                        await unwrap(
                            uc.POST("/api/v1/services/{id}/start", {
                                params: { path: { id: service } },
                                signal,
                            }),
                        );
                    else
                        await unwrap(
                            uc.POST("/api/v1/services/{id}/stop", {
                                params: { path: { id: service } },
                                signal,
                            }),
                        );
                } catch (error) {
                    throw new ORPCError("BAD_GATEWAY", {
                        message:
                            error instanceof Error
                                ? `Couldn't ${input.running ? "start" : "stop"} the sandbox: ${error.message}`
                                : "Couldn't reach the cluster's sidecar.",
                    });
                }

                const moved = await setSandboxRunningState(
                    lockedDb,
                    input.resourceId,
                    input.running,
                );

                if (!moved)
                    throw new ORPCError("CONFLICT", {
                        message: "The sandbox state changed while updating it.",
                    });

                return { status: input.running ? ("running" as const) : ("stopped" as const) };
            } finally {
                await lock.release();
            }
        }),
    // Deploys the sandbox again. Uncloud changes the limits of the running container when it can, and
    // replaces it otherwise, such as when a limit is removed: only its volume survives that.
    setLimits: organizationProcedure
        .meta(scope("sandboxes", "write"))
        .meta(audit("sandbox.set_limits", "resource", ["cpus", "memory"]))
        .input(
            v.object({
                ...resourceInput,
                cpus: v.nullable(sandboxCpus),
                memory: v.nullable(sandboxMemory),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            // A failed deploy may need other limits; a failed destroy must not bring the sandbox back.
            const from: SandboxStatus[] =
                (await latestAttempt(db, input.resourceId)) === "DestroySandbox"
                    ? ["running"]
                    : ["running", "failed"];

            return request(
                db,
                organizationId,
                input.projectId,
                input.resourceId,
                from,
                "ProvisionSandbox",
                { cpus: input.cpus, memory: input.memory },
                access,
            );
        }),
    // Applied from the canvas like a bucket's removal: the job removes the container, then the resource.
    destroy: organizationProcedure
        .meta(scope("sandboxes", "write"))
        .meta(audit("sandbox.destroy", "resource"))
        .input(v.object({ ...resourceInput, deleteVolume: v.optional(v.boolean()) }))
        .handler(({ context: { access, db, organizationId }, input }) =>
            request(
                db,
                organizationId,
                input.projectId,
                input.resourceId,
                ["provisioning", "running", "stopped", "failed"],
                "DestroySandbox",
                // Undefined keeps what the sandbox was created with, or what an earlier destroy asked for.
                { ephemeral: input.deleteVolume },
                access,
            ),
        ),
    // Repeats whichever attempt failed last: provisioning deploys again, destroying removes again.
    retry: organizationProcedure
        .meta(scope("sandboxes", "write"))
        .meta(audit("sandbox.retry", "resource"))
        .input(v.object(resourceInput))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const latest = await latestAttempt(db, input.resourceId);

            return request(
                db,
                organizationId,
                input.projectId,
                input.resourceId,
                ["failed"],
                latest === "DestroySandbox" ? "DestroySandbox" : "ProvisionSandbox",
                {},
                access,
            );
        }),
};
