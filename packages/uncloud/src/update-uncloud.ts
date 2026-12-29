import type { Database } from "@clowder/db";
import { openAdvisoryLock } from "@clowder/db/advisory-lock";
import { createDeploymentLogBatcher, setDeploymentStatus } from "@clowder/db/deployments";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { addMachineLock } from "./add-machine";
import { hasSidecar, ucClient, unwrap, type UcClient } from "./index";
import { bounded } from "./initialize-cluster";
import type { Log } from "./ssh-setup";
import { isOlderUncloud, UNCLOUD_VERSION } from "./uncloud-version";

type Machine = { id: string; name: string };

// Older daemons store the cluster in another format and can't talk to newer ones.
const OLDEST_VERSION = "0.20.0";

const POLL_MS = 3_000;

// A little longer than systemd lets the installer run.
const INSTALL_TIMEOUT = 11 * 60_000;

const READY_TIMEOUT = 5 * 60_000;

const UNIT = "clowder-uncloud-update";

const LOG_FILE = `/run/${UNIT}.log`;

// Uncloud's own installer replaces the daemon and its systemd units, then restarts it.
// Uncloud 0.21 moved the API socket, and a running sidecar keeps dialing the old path. It's restarted
// even if the installer failed, since the daemon may have moved the socket by then.
const INSTALL = `(
    set -eo pipefail
    legacy=
    if [ -S /run/uncloud/uncloud.sock ]; then legacy=1; fi
    installer=$(curl -fsSL --retry 3 "https://raw.githubusercontent.com/psviderski/uncloud/v$1/scripts/install.sh")
    code=0
    UNCLOUD_VERSION=$1 bash -c "$installer" || code=$?
    if [ -n "$legacy" ] && [ -S /run/uncloud/api/uncloud.sock ]; then
        docker ps -q --filter label=uncloud.service.name=sidecar | xargs -r docker restart > /dev/null
    fi
    exit $code
) > ${LOG_FILE} 2>&1
echo "exit $?" >> ${LOG_FILE}`;

// Its own systemd unit, since this command's connection ends when the daemon restarts.
// One that still runs was started by an interrupted attempt, so it's followed instead.
const START = `systemctl is-active --quiet ${UNIT} && exit 0
rm -f ${LOG_FILE}
exec systemd-run --quiet --collect --unit=${UNIT} --property=RuntimeMaxSec=600 bash -c "$1" bash "$2"`;

/** Runs a command on the machine's host. */
async function runOnHost(uc: UcClient, machine: Machine, command: string[], signal: AbortSignal) {
    const { exitCode, stdout, stderr } = await unwrap(
        uc.POST("/api/v1/machines/{id}/exec", {
            params: { path: { id: machine.id } },
            body: { command },
            signal: bounded(signal, 30_000),
        }),
    );

    if (exitCode !== 0)
        throw new Error(stderr.trim() || `A command on ${machine.name} exited with ${exitCode}.`);

    return stdout;
}

/** The machines to update, the one Clowder reaches the cluster through last. */
async function outdatedMachines(uc: UcClient, signal: AbortSignal) {
    const { machines } = await unwrap(
        uc.GET("/api/v1/cluster/diagnostics", { signal: bounded(signal, 60_000) }),
    );

    const unavailable = machines.filter(({ state }) => state !== "Up");

    if (unavailable.length)
        throw new Error(
            `Every machine has to be up. Bring back or remove ${unavailable.map(({ name }) => name).join(", ")}, then update again.`,
        );

    // Daemons from before 0.20 don't report their version.
    const unsupported = machines.filter(
        ({ daemonVersion }) => !daemonVersion || isOlderUncloud(daemonVersion, OLDEST_VERSION),
    );

    if (unsupported.length)
        throw new Error(
            `Clowder can't update Uncloud from before ${OLDEST_VERSION}. Update it by hand on ${unsupported.map(({ name }) => name).join(", ")}, following Uncloud's release notes.`,
        );

    return machines
        .filter(({ daemonVersion }) => isOlderUncloud(daemonVersion))
        .toSorted((a, b) => Number(a.connected ?? false) - Number(b.connected ?? false));
}

/** Asks for the outdated machines until every machine is up again, or throws why one isn't in the end. */
async function retryUntilUp(uc: UcClient, signal: AbortSignal, pollMs: number) {
    const deadline = Date.now() + READY_TIMEOUT;

    for (;;) {
        await delay(pollMs, undefined, { signal });

        try {
            return await outdatedMachines(uc, signal);
        } catch (error) {
            if (signal.aborted || Date.now() >= deadline) throw error;
        }
    }
}

/** Runs the installer on the machine and copies what it prints to the log. */
async function install(
    uc: UcClient,
    machine: Machine,
    log: Log,
    signal: AbortSignal,
    pollMs: number,
) {
    await runOnHost(uc, machine, ["sh", "-c", START, "sh", INSTALL, UNCLOUD_VERSION], signal);

    const deadline = Date.now() + INSTALL_TIMEOUT;
    let logged = 0;

    while (Date.now() < deadline) {
        await delay(pollMs, undefined, { signal });

        // The machine doesn't answer while its daemon restarts.
        const output = await runOnHost(uc, machine, ["cat", LOG_FILE], signal).catch(
            (error: Error) => {
                if (signal.aborted) throw error;

                return "";
            },
        );

        // What follows the last newline is a line still being written.
        const lines = stripVTControlCharacters(output).split("\n").slice(0, -1);
        const exit = /^exit (\d+)$/.exec(lines.at(-1) ?? "")?.[1];

        if (exit !== undefined) lines.pop();

        for (const line of lines.slice(logged)) if (line.trim()) log(line.trimEnd());
        logged = Math.max(logged, lines.length);

        if (exit === "0") return;

        if (exit !== undefined)
            throw new Error(
                `Updating ${machine.name} failed: ${lines.at(-1)?.trim() || `the installer exited with ${exit}.`}`,
            );
    }

    throw new Error(
        `Updating ${machine.name} took too long. Check the machine, then update again.`,
    );
}

/** Waits until the cluster sees the machine up on the new version. */
async function waitUntilUpdated(
    uc: UcClient,
    machine: Machine,
    signal: AbortSignal,
    pollMs: number,
) {
    const deadline = Date.now() + READY_TIMEOUT;

    while (Date.now() < deadline) {
        const machines = await unwrap(
            uc.GET("/api/v1/machines", { signal: bounded(signal, 30_000) }),
        ).then(
            ({ items }) => items,
            (error: Error) => {
                if (signal.aborted) throw error;

                return [];
            },
        );

        const updated = machines.find(({ id }) => id === machine.id);

        if (
            updated?.state === "Up" &&
            updated.daemonVersion &&
            !isOlderUncloud(updated.daemonVersion)
        )
            return;

        await delay(pollMs, undefined, { signal });
    }

    throw new Error(
        `${machine.name} didn't come back on Uncloud ${UNCLOUD_VERSION} in time. Check "journalctl -u uncloud" on it.`,
    );
}

/** Updates Uncloud on the cluster's machines, one at a time, as the `UpdateUncloud` deployment `deploymentId`. */
export async function updateUncloud(
    db: Database,
    deploymentId: string,
    signal: AbortSignal,
    pollMs = POLL_MS,
) {
    const claimed = await db.$client.query<{ clusterId: string; resumed: boolean }>(
        `UPDATE deployments SET status = 'running', error = NULL, finished_at = NULL, updated_at = now()
         FROM (SELECT id, status FROM deployments WHERE id = $1 FOR UPDATE) AS before
         WHERE deployments.id = before.id AND name = 'UpdateUncloud'
           AND before.status IN ('queued', 'running')
         RETURNING cluster_id AS "clusterId", before.status = 'running' AS resumed`,
        [deploymentId],
    );

    const attempt = claimed.rows[0];

    // Cancelled, settled or deleted since it was queued.
    if (!attempt) return;

    const { clusterId, resumed } = attempt;

    const logs = createDeploymentLogBatcher(db, deploymentId);

    const log: Log = (text, level = "info", event) => {
        logs.push(text, level, event);
    };

    // The same lock as adding and removing machines, which change what's being updated.
    const lock = await openAdvisoryLock(db, addMachineLock(clusterId));

    try {
        // A cancelled attempt keeps going until its worker's next heartbeat.
        if (!(await lock.tryAcquire()))
            throw new Error("An earlier attempt is still stopping. Retry in a few seconds.");

        const cluster = await db.query.clusters.findFirst({ where: { id: clusterId } });

        if (!cluster || !hasSidecar(cluster)) throw new Error("Only Uncloud clusters run this.");

        const uc = ucClient(cluster.sidecarUrl, {
            token: cluster.sidecarToken,
            certificate: cluster.sidecarCertificate,
        });

        const machines = await outdatedMachines(uc, signal).catch((error: Error) => {
            if (signal.aborted || !resumed) throw error;

            // The interrupted attempt's installer may be restarting a machine right now.
            return retryUntilUp(uc, signal, pollMs);
        });

        // Asked of every machine first, so a missing sidecar or tool doesn't stop the update halfway.
        for (const machine of machines)
            await runOnHost(
                uc,
                machine,
                ["sh", "-c", "command -v systemd-run && command -v curl && command -v bash"],
                signal,
            ).catch((error: Error) => {
                if (signal.aborted) throw error;

                throw new Error(
                    `Clowder can't update ${machine.name}. It needs the Clowder sidecar, systemd, curl and bash: ${error.message}`,
                );
            });

        for (const machine of machines) {
            log(`Updating ${machine.name} to Uncloud ${UNCLOUD_VERSION}...`);
            await install(uc, machine, log, signal, pollMs);
            await waitUntilUpdated(uc, machine, signal, pollMs);
            log(`${machine.name} runs Uncloud ${UNCLOUD_VERSION}.`);
        }

        if (!machines.length)
            log(`Every machine already runs Uncloud ${UNCLOUD_VERSION} or newer.`);

        // Viewers stop reading at the final status, so the last lines go first.
        await logs.flush();
        await setDeploymentStatus(db, deploymentId, "ready");
    } catch (error) {
        // Interruption is not a failure: the job is released and runs again.
        if (signal.aborted) throw error;

        const message = error instanceof Error ? error.message : "Updating Uncloud failed.";
        log(message, "error");
        await logs.flush();
        await setDeploymentStatus(db, deploymentId, "failed", message);

        throw new Error(message);
    } finally {
        await logs.flush();
        // Released last, so the next attempt only starts after this one's final writes.
        await lock.release();
    }
}
