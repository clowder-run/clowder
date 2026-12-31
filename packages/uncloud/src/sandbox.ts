import type { Database } from "@clowder/db";
import { openAdvisoryLock } from "@clowder/db/advisory-lock";
import { createDeploymentLogBatcher, setDeploymentStatus } from "@clowder/db/deployments";
import {
    getSandboxWork,
    deleteSandboxResource,
    markSandboxFailed,
    markSandboxRunning,
    SANDBOX_DATA,
    sandboxServiceName,
    setSandboxVolumeMachine,
    type SandboxDeploymentName,
    type SandboxRow,
} from "@clowder/db/sandboxes";
import { hasSidecar, ucClient, UcApiError, unwrap, type UcClient } from "./index";
import { setTimeout as sleep } from "node:timers/promises";
import { stringify } from "yaml";
import { deployCompose } from "./deploy-compose";

/** The advisory lock an attempt holds while it runs, so a sandbox has one at a time. */
export function sandboxLock(resourceId: string) {
    return `clowder:sandbox:${resourceId}`;
}

// How often a destroy checks whether the attempt it waits for has stopped.
const LOCK_POLL_MS = 2000;

type Work = NonNullable<Awaited<ReturnType<typeof getSandboxWork>>>;

type Log = (text: string, level?: "info" | "debug" | "error", event?: string) => Promise<void>;

// Compose interpolates `$`, so a literal one is written `$$`.
function literal(value: string) {
    return value.replaceAll("$", () => "$$");
}

/** Parses the JSON-encoded custom env map stored on a sandbox row. */
export function parseSandboxEnv(raw: string | null | undefined): Record<string, string> {
    if (!raw) return {};

    try {
        // SAFETY: `sandboxes.env` is only written by JSON.stringify on validated Record<string, string>.
        return JSON.parse(raw) as Record<string, string>;
    } catch {
        return {};
    }
}

// Docker's DNS on 127.0.0.11 can't be reached from runtimes with a network stack of their own, like
// Kata and gVisor, so they use the gateway, where Uncloud serves DNS. Stock images have no `ip`, and
// Kata can show a cut-off resolv.conf at boot, so the address comes from /proc/net/route, as hex in
// reverse byte order.
const USE_GATEWAY_DNS = `gateway=$$(awk '$$2 == "00000000" { for (i = 7; i > 0; i -= 2) printf "0x%s ", substr($$3, i, 2); exit }' /proc/net/route)
printf 'nameserver %d.%d.%d.%d\\nsearch internal.\\n' $$gateway > /etc/resolv.conf
`;

/**
 * Starts SSH in a stock Debian or Ubuntu image. The install runs once per container: a restart
 * keeps its filesystem. `$$` is Compose's escape, so the shell reads the variables at start.
 */
function startScript(slug: string, runtime: string | null) {
    // The slug is only lowercase letters, digits and hyphens, so it's safe inside quotes.
    return `set -e
${runtime ? USE_GATEWAY_DNS : ""}command -v sshd >/dev/null || { apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server; }
mkdir -p /run/sshd /root/.ssh /etc/ssh/sshd_config.d
ssh-keygen -A
echo 'PermitRootLogin yes' > /etc/ssh/sshd_config.d/clowder.conf
echo 'Welcome to ${slug}, a Clowder sandbox.' > /etc/motd
printf '%s\\n' "$\${SSH_AUTHORIZED_KEYS:-}" > /root/.ssh/authorized_keys
if [ -n "$\${SANDBOX_PASSWORD:-}" ]; then printf '%s\\n' "root:$$SANDBOX_PASSWORD" | chpasswd; fi
exec /usr/sbin/sshd -D -e
`;
}

/** The Compose file that runs a sandbox on Uncloud: an image with SSH, nothing more. */
export function sandboxCompose(sandbox: SandboxRow, volume: string) {
    const customEnv = Object.fromEntries(
        Object.entries(parseSandboxEnv(sandbox.env)).map(([key, value]) => [key, literal(value)]),
    );

    // `stringify` drops undefined values, so unset options leave no key behind.
    const service = {
        image: sandbox.image,
        runtime: sandbox.runtime ?? undefined,
        cpus: sandbox.cpus ?? undefined,
        mem_limit: sandbox.memory ?? undefined,
        environment: {
            ...customEnv,
            SSH_AUTHORIZED_KEYS: sandbox.authorizedKeys
                ? literal(sandbox.authorizedKeys)
                : undefined,
            SANDBOX_PASSWORD: sandbox.password ? literal(sandbox.password) : undefined,
        },
        entrypoint: ["sh", "-c"],
        command: [startScript(sandbox.slug, sandbox.runtime)],
        volumes: [`${volume}:${SANDBOX_DATA}`],
        "x-ports": [`${sandbox.sshPort}:22/tcp@host`],
        "x-machines": sandbox.machine ?? undefined,
    };

    return stringify({
        services: { [sandboxServiceName(sandbox.slug)]: service },
        volumes: { [volume]: {} },
    });
}

/** The Compose file as Clowder shows it, in deployments and the panel: secrets stay hidden. */
export function sandboxSpec(sandbox: SandboxRow, volume: string) {
    const maskedEnv = sandbox.env
        ? JSON.stringify(
              Object.fromEntries(
                  Object.keys(parseSandboxEnv(sandbox.env)).map((key) => [key, "********"]),
              ),
          )
        : null;

    return sandboxCompose(
        { ...sandbox, password: sandbox.password && "********", env: maskedEnv },
        volume,
    );
}

// Where users SSH to: the public IP, else the address its WireGuard endpoint advertises.
async function machineAddress(uc: UcClient, machine: string, signal: AbortSignal) {
    const machines = await unwrap(uc.GET("/api/v1/machines", { signal }));
    const found = machines.items.find((item) => item.name === machine);
    const endpoint = found?.network?.endpoints[0];

    return (
        found?.publicIp ??
        (endpoint ? endpoint.replace(/:\d+$/u, "").replace(/^\[|\]$/gu, "") : null)
    );
}

// A sandbox that never deployed, or a retry after removal, has nothing left to remove.
async function removeService(uc: UcClient, service: string, signal: AbortSignal) {
    await unwrap(
        uc.DELETE("/api/v1/services/{id}", { params: { path: { id: service } }, signal }),
    ).catch((error) => {
        if (!(error instanceof UcApiError && error.status === 404)) throw error;
    });
}

/**
 * The cluster's machines, refusing when one is offline or suspected to be: Uncloud lists volumes
 * without the ones on machines that don't answer, so their data would be taken for gone.
 */
export async function machinesForVolumes(uc: UcClient, signal: AbortSignal) {
    const { items } = await unwrap(uc.GET("/api/v1/machines", { signal }));
    const offline = items.filter((item) => item.state.toLowerCase() !== "up");

    if (offline.length)
        throw new Error(
            `${offline.map((item) => item.name).join(", ")} isn't online and may hold the data. Bring it back, or remove it from the cluster, then try again.`,
        );

    return items.map((item) => item.name);
}

/**
 * Deletes a Docker volume from every machine that has one by its name. Never forced: Docker refuses
 * a volume a container still uses. Asks each machine itself, so one that doesn't answer is an error.
 */
export async function removeVolume(uc: UcClient, volumeName: string, signal: AbortSignal) {
    for (const machine of await machinesForVolumes(uc, signal)) {
        await unwrap(
            uc.DELETE("/api/v1/machines/{machine}/volumes/{volume}", {
                params: { path: { machine, volume: volumeName } },
                signal,
            }),
        ).catch((error) => {
            if (!(error instanceof UcApiError && error.status === 404)) throw error;
        });
    }
}

/**
 * Runs one attempt as its deployment, like AddMachine: claims the row, writes every line to
 * its log, then settles both the deployment and the sandbox.
 */
async function runAttempt(
    db: Database,
    deploymentId: string,
    name: SandboxDeploymentName,
    signal: AbortSignal,
    work: (sandbox: Work, uc: UcClient, log: Log) => Promise<void>,
) {
    const claimed = await db.$client.query<{ resourceId: string | null }>(
        `UPDATE deployments SET status = 'running', error = NULL, finished_at = NULL, updated_at = now()
         WHERE id = $1 AND name = $2 AND status IN ('queued', 'running')
         RETURNING resource_id AS "resourceId"`,
        [deploymentId, name],
    );

    // Cancelled, settled or deleted since it was queued.
    const resourceId = claimed.rows[0]?.resourceId;

    if (!resourceId) return;

    const logs = createDeploymentLogBatcher(db, deploymentId);

    // Status lines carry no event, so the timeline shows them as notes like a resource deploy.
    const log: Log = async (text, level, event) => {
        logs.push(text, level, event);

        // Saved right away: a destroy deletes the deployment, with its logs, after its last one.
        if (!event) await logs.flush();
    };

    const lock = await openAdvisoryLock(db, sandboxLock(resourceId));

    try {
        let acquired = await lock.tryAcquire();

        // A cancelled deploy keeps going until its worker's next heartbeat. A destroy waits it
        // out: it could create the container after the removal, or, once the name is free, remove a
        // new sandbox that took it. Its own timeout bounds the wait.
        if (!acquired && name === "DestroySandbox") {
            await log("Waiting for the running deploy to stop.");

            while (!acquired) {
                await sleep(LOCK_POLL_MS, undefined, { signal });
                acquired = await lock.tryAcquire();
            }
        }

        if (!acquired)
            throw new Error("An earlier attempt is still stopping. Retry in a few seconds.");

        const found = await getSandboxWork(db, resourceId);

        if (!found) throw new Error("The sandbox no longer exists.");

        if (!hasSidecar(found.cluster)) throw new Error("Only Uncloud clusters run this.");

        const uc = ucClient(found.cluster.sidecarUrl, {
            token: found.cluster.sidecarToken,
            certificate: found.cluster.sidecarCertificate,
        });

        await work(found, uc, log);
        // Viewers stop reading at the final status, so the last lines go first.
        await logs.flush();
        await setDeploymentStatus(db, deploymentId, "ready");
    } catch (error) {
        // Interruption is not a failure: the job is released and runs again.
        if (signal.aborted) throw error;

        const message = error instanceof Error ? error.message : `${name} failed.`;

        await log(message, "error", "error");
        await logs.flush();
        await setDeploymentStatus(db, deploymentId, "failed", message);
        await markSandboxFailed(db, resourceId, name);

        throw new Error(message);
    } finally {
        // Released last, so a waiting destroy only starts after this attempt's final writes.
        await logs.flush();

        await lock.release();
    }
}

export function provisionSandbox(db: Database, deploymentId: string, signal: AbortSignal) {
    return runAttempt(db, deploymentId, "ProvisionSandbox", signal, async (work, uc, log) => {
        const { sandbox, cluster, volume } = work;
        const service = sandboxServiceName(sandbox.slug);

        if (!volume)
            throw new Error("The sandbox's volume is gone. Destroy it and create a new one.");

        // What the deployment's "View spec" shows.
        await db.$client.query("UPDATE deployments SET spec = $2 WHERE id = $1", [
            deploymentId,
            sandboxSpec(sandbox, volume.name),
        ]);
        await log(`Deploying ${service} to ${cluster.name}.`);

        const secrets = [
            ...(sandbox.password ? [sandbox.password] : []),
            ...Object.values(parseSandboxEnv(sandbox.env)).filter((value) => value.length > 0),
        ];

        await deployCompose(
            uc,
            sandboxCompose(sandbox, volume.name),
            signal,
            log,
            [service],
            secrets,
            async (percent) => {
                await db.$client.query(
                    "UPDATE deployments SET progress = $2 WHERE id = $1 AND status = 'running' AND progress < $2",
                    [deploymentId, percent],
                );
            },
        );

        // The sandbox already runs, so a failed lookup only costs the SSH address, not the sandbox.
        // Its container's machine is where the volume is: a reused one may exist on several.
        const host = await unwrap(
            uc.GET("/api/v1/services/{id}", { params: { path: { id: service } }, signal }),
        )
            .then(async (deployed) => {
                const machine = deployed.containers[0]?.machineName;

                if (!machine) return null;

                await setSandboxVolumeMachine(db, volume.id, machine);

                return machineAddress(uc, machine, signal);
            })
            .catch(async (error) => {
                signal.throwIfAborted();
                await log(
                    `Couldn't look up where it runs: ${error instanceof Error ? error.message : error}`,
                    "error",
                );

                return null;
            });

        if (await markSandboxRunning(db, sandbox.resourceId, host)) {
            await log(
                host
                    ? `SSH is open at ${host}:${sandbox.sshPort}.`
                    : `SSH is open on port ${sandbox.sshPort}.`,
            );

            return;
        }

        // Destroyed while this deploy ran: its removal may have come first, so this container is nobody's.
        await removeService(uc, service, signal);
        await log("The sandbox was destroyed meanwhile, so its container was removed again.");
    });
}

export function destroySandbox(db: Database, deploymentId: string, signal: AbortSignal) {
    return runAttempt(
        db,
        deploymentId,
        "DestroySandbox",
        signal,
        async ({ sandbox, volume }, uc, log) => {
            const service = sandboxServiceName(sandbox.slug);

            await log(`Removing ${service}.`);
            await removeService(uc, service, signal);

            if (sandbox.ephemeral && volume) {
                await removeVolume(uc, volume.name, signal);
                await log("Removed along with its volume.");
                await deleteSandboxResource(db, sandbox.resourceId, true);

                return;
            }

            await log("Removed. Its volume was kept for reuse.");
            await deleteSandboxResource(db, sandbox.resourceId, false);
        },
    );
}
