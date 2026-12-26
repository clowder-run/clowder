import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import type { Grant } from "@clowder/db/member-grants";
import { getSandboxWork, SANDBOX_PREFIX } from "@clowder/db/sandboxes";
import { kubernetesCredentials } from "@clowder/db/clusters";
import {
    clusters,
    deployments,
    kubernetesClusters,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { podShell } from "@clowder/kubernetes/exec";
import { namespaceOf } from "../environment-kind";
import { runningPod, workloadNames } from "@clowder/kubernetes/pods";
import { hasSidecar, openTerminal } from "@clowder/uncloud";
import { BACKUP_AGENT_SERVICE } from "@clowder/uncloud/backup-agent";
import { formatComposeFile, prefixName, resourceComposePrefix } from "@clowder/uncloud/compose";
import { clusterReservedServices, deployedServiceNames } from "@clowder/uncloud/stale-services";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type { ClientChannel } from "ssh2";
import * as v from "valibot";

import { audit } from "../audit";
import type { Context } from "../context";
import { liveGrants } from "../grants";
import {
    capabilityMissing,
    organizationProcedure,
    publicProcedure,
    requireAuth,
    resourceMiddleware,
    uncloudOnly,
} from "..";
import { accessFor, assertEnvironmentAccess, unscoped, type ScopeMeta } from "../scopes";
import { cancellableStream, recheckAccess } from "../stream";

export type TerminalEvent = { type: "open"; id: string } | { type: "output"; data: string };

type Shell = {
    output: Duplex;
    write: (data: string) => void;
    resize: (cols: number, rows: number) => void;
    close: () => void;
};

type TerminalResource = Pick<typeof resources.$inferSelect, "type" | "projectId" | "environmentId">;

type TerminalOwner = {
    userId: string;
    organizationId: string;
    resourceId: string;
    session: Context["session"];
};

/** Rejects unless `grants` allow running commands in the resource, or in the sandbox it is. */
function assertTerminalAccess(
    grants: readonly Grant[],
    { type, projectId, environmentId }: TerminalResource,
) {
    const exec: ScopeMeta = {
        domain: type === "sandbox" ? "sandboxes" : "resources",
        action: "exec",
    };

    assertEnvironmentAccess(accessFor(grants, exec), projectId, environmentId);
}

/** `assertTerminalAccess` as things are now: grants change, sessions expire, and a move takes the resource elsewhere. */
async function assertLiveTerminalAccess(
    db: Database,
    { organizationId, resourceId, session }: TerminalOwner,
) {
    const [grants, [resource]] = await Promise.all([
        liveGrants({ db, session }, organizationId),
        db
            .select({
                type: resources.type,
                projectId: resources.projectId,
                environmentId: resources.environmentId,
            })
            .from(resources)
            .where(eq(resources.id, resourceId)),
    ]);

    if (!resource) throw new ORPCError("NOT_FOUND", { message: "This resource was deleted." });

    assertTerminalAccess(grants ?? [], resource);
}

const TERMINAL_IDLE_TIMEOUT_MS = 30 * 60_000;

// How long typing goes by its last check. Enter, control keys and pastes, which can run something,
// are always checked.
const TYPING_RECHECK_MS = 2_000;

const TYPED_CHARACTER = /^\P{Cc}$/u;

const MAX_USER_TERMINAL_SESSIONS = 10;

// shortcut: shells live in this process, so input must reach the server that opened them; share
// sessions across processes before running several web replicas.
const sessions = new Map<
    string,
    Shell &
        TerminalOwner & {
            touch: () => void;
            /** When access was last checked, in `performance.now()` time. */
            checkedAt: number;
            writeQueue: Promise<void>;
        }
>();

// Tracks both in-flight opens and active sessions synchronously so concurrent opens
// cannot bypass the per-user session cap.
const activeUserSessions = new Map<string, number>();

function reserveUserSession(userId: string): (() => void) | null {
    const count = activeUserSessions.get(userId) ?? 0;

    if (count >= MAX_USER_TERMINAL_SESSIONS) return null;

    activeUserSessions.set(userId, count + 1);

    let released = false;

    return () => {
        if (released) return;

        released = true;
        const current = activeUserSessions.get(userId) ?? 0;

        if (current <= 1) activeUserSessions.delete(userId);
        else activeUserSessions.set(userId, current - 1);
    };
}

const id = v.pipe(v.string(), v.uuid());

const size = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000));

/**
 * A shell in a running container of one of the resource's own services: a Compose service via the
 * sidecar, or a Kubernetes workload via the API server.
 */
async function containerShell(
    db: Database,
    resource: typeof resources.$inferSelect,
    service: string | undefined,
    cols: number,
    rows: number,
    orgWideExec: boolean,
): Promise<Shell> {
    const [cluster] = await db
        .select({
            id: clusters.id,
            kind: clusters.kind,
            isInternal: projects.isInternal,
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
            capabilities: kubernetesClusters.capabilities,
        })
        .from(clusters)
        .innerJoin(projects, eq(projects.clusterId, clusters.id))
        .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
        .where(eq(projects.id, resource.projectId));

    if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

    // Internal projects hold cluster-managed services (e.g. Builders): only org-wide exec may reach them.
    if (cluster.isInternal && !orgWideExec)
        throw new ORPCError("FORBIDDEN", {
            message: "Opening a terminal in a cluster service needs organization-wide exec access.",
        });

    if (cluster.kind === "kubernetes") {
        capabilityMissing(cluster.capabilities, "exec");

        return workloadShell(db, cluster.id, resource, service, cols, rows);
    }

    if (!hasSidecar(cluster)) throw uncloudOnly();

    // Resolve against the latest deployed snapshot when present, so changing `prefixNames` after
    // deploy cannot retarget a shell onto unprefixed cluster or sibling services.
    const [[snapshot], reserved, { others }] = await Promise.all([
        db
            .select({
                spec: deployments.spec,
                prefix: resourceDeploymentInputs.prefix,
            })
            .from(deployments)
            .leftJoin(
                resourceDeploymentInputs,
                eq(resourceDeploymentInputs.deploymentId, deployments.id),
            )
            .where(
                and(
                    eq(deployments.resourceId, resource.id),
                    eq(deployments.name, "DeployResource"),
                    eq(deployments.status, "ready"),
                ),
            )
            .orderBy(...liveDeploymentFirst)
            .limit(1),
        clusterReservedServices(db, cluster.id, resource.id),
        deployedServiceNames(db, cluster.id, resource.id),
    ]);

    const spec = snapshot?.spec ?? resource.spec;
    const prefix = snapshot ? (snapshot.prefix ?? undefined) : resourceComposePrefix(resource);

    const names = spec?.trim() ? formatComposeFile(spec, prefix).serviceNames : [];
    const name = service === undefined ? names[0] : prefixName(service, prefix);
    const otherServices = new Set(others);

    // Unprefixed Compose can take these names, and their containers hold the sidecar's root
    // access to the hosts, certificates, monitoring data, or another resource's service.
    const blocked =
        !name ||
        !names.includes(name) ||
        reserved.has(name) ||
        otherServices.has(name) ||
        name === "sidecar" ||
        name === "caddy" ||
        name === BACKUP_AGENT_SERVICE ||
        name.startsWith("clowder-monitoring-") ||
        name.startsWith(SANDBOX_PREFIX);

    if (blocked)
        throw new ORPCError("NOT_FOUND", {
            message: "This resource has no service to open a shell in.",
        });

    const socket = await openTerminal(cluster.sidecarUrl, name, {
        token: cluster.sidecarToken,
        certificate: cluster.sidecarCertificate,
    }).catch(() => {
        throw new ORPCError("BAD_GATEWAY", {
            message: "Couldn't open a shell. Check that the cluster's sidecar is up to date.",
        });
    });

    // Until the stream reads it, an unhandled error would crash the server.
    socket.on("error", () => socket.destroy());

    const send = (message: { stdin?: string; resize?: [number, number] }) =>
        socket.write(JSON.stringify(message));

    send({ resize: [cols, rows] });

    return {
        output: socket,
        write: (data) => send({ stdin: data }),
        resize: (cols, rows) => send({ resize: [cols, rows] }),
        close: () => socket.destroy(),
    };
}

// Like the sidecar's terminal: bash where the image has it, else sh. Kubernetes sets no TERM.
const SHELL = [
    "sh",
    "-c",
    "export TERM=xterm-256color; command -v bash >/dev/null && exec bash || exec sh",
];

/** A shell in a running pod of one of the resource's own workloads, by its deployed manifests. */
async function workloadShell(
    db: Database,
    clusterId: string,
    resource: typeof resources.$inferSelect,
    service: string | undefined,
    cols: number,
    rows: number,
): Promise<Shell> {
    const credentials = await kubernetesCredentials(db, clusterId);

    if (!credentials) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

    let workloads: string[];

    try {
        workloads = resource.spec?.trim() ? workloadNames(resource.spec) : [];
    } catch {
        workloads = [];
    }

    const workload = service ?? workloads[0];

    if (!workload || !workloads.includes(workload))
        throw new ORPCError("NOT_FOUND", {
            message: "This resource has no workload to open a shell in.",
        });

    const client = kubernetesClient(credentials);
    const namespace = await namespaceOf(db, resource.environmentId);

    const pod = await runningPod(
        client,
        namespace,
        resource.id,
        workloads,
        workload,
        AbortSignal.timeout(15_000),
    ).catch((error: Error) => {
        throw new ORPCError("BAD_GATEWAY", {
            message: `Couldn't list the pods: ${error.message}`,
        });
    });

    const container = pod?.spec.containers[0]?.name;

    if (!pod || !container)
        throw new ORPCError("PRECONDITION_FAILED", { message: `${workload} has no running pod.` });

    return podShell(client, namespace, pod.metadata.name, container, SHELL, cols, rows).catch(
        (error: Error) => {
            throw new ORPCError("BAD_GATEWAY", { message: error.message });
        },
    );
}

/** An SSH session into a sandbox's VM, which only works when it was given a password. */
async function sandboxShell(db: Database, resourceId: string, cols: number, rows: number) {
    const sandbox = (await getSandboxWork(db, resourceId))?.sandbox;

    if (!sandbox) throw new ORPCError("NOT_FOUND", { message: "Sandbox not found." });

    if (!sandbox.password)
        throw new ORPCError("PRECONDITION_FAILED", {
            message:
                "This sandbox only accepts SSH keys, and Clowder doesn't have your private key. Connect from your own terminal instead.",
        });

    if (sandbox.status !== "running" || !sandbox.sshHost || !sandbox.sshPort)
        throw new ORPCError("PRECONDITION_FAILED", { message: "The sandbox isn't running." });

    // Only sandboxes need it, so it is not loaded at startup.
    const { Client } = await import("ssh2");
    const client = new Client();

    // Without a listener a late error would crash the server; a dropped connection closes the
    // channel, which ends the stream.
    client.on("error", () => client.end());

    await new Promise<void>((resolve, reject) => {
        client.once("ready", resolve).once("error", reject);
        // shortcut: any host key is accepted; record the VM's key when it's provisioned to pin it.
        client.connect({
            host: sandbox.sshHost ?? undefined,
            port: sandbox.sshPort ?? undefined,
            username: "root",
            password: sandbox.password ?? undefined,
            readyTimeout: 15_000,
        });
    }).catch((error: Error) => {
        client.end();
        throw new ORPCError("BAD_GATEWAY", {
            message: `Couldn't SSH into the sandbox: ${error.message}`,
        });
    });

    const channel = await new Promise<ClientChannel>((resolve, reject) =>
        client.shell({ term: "xterm-256color", cols, rows }, (error, channel) =>
            error ? reject(error) : resolve(channel),
        ),
    ).catch((error: Error) => {
        client.end();
        throw new ORPCError("BAD_GATEWAY", { message: `Couldn't open a shell: ${error.message}` });
    });

    channel.once("close", () => client.end());

    return {
        output: channel,
        write: (data) => channel.write(data),
        resize: (cols, rows) => channel.setWindow(rows, cols, 0, 0),
        close: () => client.end(),
    } satisfies Shell;
}

async function* shellEvents(
    db: Database,
    shell: Shell,
    owner: TerminalOwner,
    signal: AbortSignal,
    onAbort: () => void,
    releaseSlot: () => void,
): AsyncGenerator<TerminalEvent> {
    const sessionId = randomUUID();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const touch = () => {
        if (idleTimer) clearTimeout(idleTimer);

        idleTimer = setTimeout(() => {
            shell.close();
        }, TERMINAL_IDLE_TIMEOUT_MS);
        idleTimer.unref();
    };

    sessions.set(sessionId, {
        ...shell,
        ...owner,
        touch,
        checkedAt: -Infinity,
        writeQueue: Promise.resolve(),
    });
    touch();

    // Output keeps coming without the user typing, which is what `send` checks.
    const auth = recheckAccess(() => assertLiveTerminalAccess(db, owner));

    auth.signal.addEventListener("abort", shell.close, { once: true });

    try {
        yield { type: "open", id: sessionId };

        // Keeps characters split across chunks whole.
        const decoder = new TextDecoder();

        for await (const chunk of shell.output) {
            touch();
            yield { type: "output", data: decoder.decode(chunk, { stream: true }) };
        }
    } catch (error) {
        // Leaving the tab destroys the shell mid-read; that is no failure.
        if (!signal.aborted) throw error;
    } finally {
        if (idleTimer) clearTimeout(idleTimer);
        auth.stop();
        signal.removeEventListener("abort", onAbort);
        sessions.delete(sessionId);
        shell.close();
        releaseSlot();
    }
}

export const terminalRouter = {
    /** Opens a shell, yielding its session ID first, then its output until it exits. */
    open: organizationProcedure
        // Which permission it takes depends on the resource; see `assertTerminalAccess`.
        .meta(unscoped())
        .meta(audit("resource.open_terminal", "resource", ["service"]))
        .use(requireAuth)
        .input(
            v.object({
                projectId: id,
                resourceId: id,
                // The canvas's service name, without the resource's prefix; the first service when absent.
                service: v.optional(v.pipe(v.string(), v.maxLength(255))),
                cols: size,
                rows: size,
            }),
        )
        .use(resourceMiddleware)
        .handler(async ({ context, input, signal }) => {
            const { access, db, organizationId, resource, session } = context;

            assertTerminalAccess(access.grants, resource);

            const releaseSlot = reserveUserSession(session.user.id);

            if (!releaseSlot)
                throw new ORPCError("TOO_MANY_REQUESTS", {
                    message: "Too many open terminal sessions. Close one before opening another.",
                });

            let shell: Shell;

            try {
                const orgWideExec =
                    accessFor(access.grants, { domain: "resources", action: "exec" }).targets
                        .scope === "all";

                // Opened before streaming, so a failure fails the call, which is what gets audited.
                shell =
                    resource.type === "sandbox"
                        ? await sandboxShell(db, resource.id, input.cols, input.rows)
                        : await containerShell(
                              db,
                              resource,
                              input.service,
                              input.cols,
                              input.rows,
                              orgWideExec,
                          );
            } catch (error) {
                releaseSlot();
                throw error;
            }

            return cancellableStream((streamSignal) => {
                const onAbort = () => {
                    shell.close();
                    releaseSlot();
                };

                // Closing the shell ends the loop below when the client goes away, and frees it
                // when that happens before anything was read.
                if (streamSignal.aborted) onAbort();
                else streamSignal.addEventListener("abort", onAbort, { once: true });

                return shellEvents(
                    db,
                    shell,
                    { userId: session.user.id, organizationId, resourceId: resource.id, session },
                    streamSignal,
                    onAbort,
                    releaseSlot,
                );
            }, signal);
        }),

    /** Sends keystrokes or a new size to a shell this user opened. */
    send: publicProcedure
        .use(requireAuth)
        .input(
            v.object({
                id: v.string(),
                data: v.optional(v.pipe(v.string(), v.maxLength(65_536))),
                size: v.optional(v.tuple([size, size])),
            }),
        )
        .handler(async ({ context: { db, session }, input }) => {
            const shell = sessions.get(input.id);

            if (!shell || shell.userId !== session.user.id)
                throw new ORPCError("NOT_FOUND", { message: "This terminal has closed." });

            // Serialize per-shell writes so async membership checks never reorder keystrokes.
            const run = shell.writeQueue.then(async () => {
                const now = performance.now();

                if (
                    !TYPED_CHARACTER.test(input.data ?? "") ||
                    now - shell.checkedAt >= TYPING_RECHECK_MS
                ) {
                    try {
                        await assertLiveTerminalAccess(db, shell);
                    } catch (error) {
                        shell.close();
                        throw error;
                    }

                    shell.checkedAt = now;
                }

                if (sessions.get(input.id) !== shell)
                    throw new ORPCError("NOT_FOUND", { message: "This terminal has closed." });

                shell.touch();

                if (input.data) shell.write(input.data);

                if (input.size) shell.resize(...input.size);
            });

            // Keep subsequent sends moving even if one call rejects.
            shell.writeQueue = run.catch(() => {});

            await run;
        }),
};
