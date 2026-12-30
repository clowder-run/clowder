import type { Database } from "@clowder/db";
import {
    backups,
    type ClusterHealth,
    clusters,
    environments,
    type NotificationChannelConfig,
    notificationChannels,
    type NotificationEvent,
    projects,
    resources,
} from "@clowder/db/schema/index";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { guardedLookup, isBlockedAddress } from "@clowder/config/blocked-address";
import {
    type BackupNotification,
    type ClusterNotification,
    type CrashNotification,
    SendBackupNotification,
    SendClusterNotification,
    SendCrashNotification,
    SendNotification,
} from "../jobs";
import { runWithJobStore } from "../store";
import {
    backupNotice,
    clusterEvent,
    clusterNotice,
    crashNotice,
    deploymentEvent,
    deploymentNotice,
    loadSettledDeployment,
    type Notice,
} from "./notice";
import { type Delivery, render } from "./render";

const TIMEOUT_MS = 10_000;

/**
 * POSTs a delivery. No redirects, and the response body is never read, so a user-entered URL can't
 * be used to read internal services.
 */
export function post(delivery: Delivery, signal: AbortSignal): Promise<void> {
    const url = new URL(delivery.url);
    const host = url.hostname.replace(/^\[|\]$/gu, "");

    if (url.protocol !== "https:" && url.protocol !== "http:")
        return Promise.reject(new Error("Only http and https URLs can be notified."));

    // Literal addresses skip the lookup.
    if (isIP(host) && isBlockedAddress(host))
        return Promise.reject(new Error(`${host} is an address Clowder won't call.`));

    return new Promise((resolve, reject) => {
        const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
            url,
            {
                method: "POST",
                headers: { "user-agent": "Clowder", ...delivery.headers },
                lookup: guardedLookup,
                signal,
            },
            (response) => {
                response.resume();
                const status = response.statusCode ?? 0;

                if (status >= 200 && status < 300) resolve();
                else reject(new Error(`The channel responded with HTTP ${status}.`));
            },
        );

        request.on("error", reject);
        request.end(delivery.body);
    });
}

function sendNotice(
    config: NotificationChannelConfig,
    sender: string,
    notice: Notice,
    signal?: AbortSignal,
) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);

    return post(
        render(config, notice, sender),
        signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
}

export function readChannelConfig(stored: string): NotificationChannelConfig {
    // SAFETY: only the notifications router writes this column, from a validated config.
    return JSON.parse(stored) as NotificationChannelConfig;
}

/** Sends a notice to a channel and keeps what became of it, which is what the dashboard shows. */
export async function deliverNotice(
    db: Pick<Database, "transaction">,
    channel: Pick<typeof notificationChannels.$inferSelect, "id" | "name" | "config">,
    notice: Notice,
    signal?: AbortSignal,
) {
    const { event, title } = notice;
    const isChannel = eq(notificationChannels.id, channel.id);

    const keep = (error: string | null) =>
        db
            .transaction(async (tx) => {
                const [current] = await tx
                    .select({ config: notificationChannels.config })
                    .from(notificationChannels)
                    .where(isChannel)
                    .for("update");

                // It went to a destination that was replaced meanwhile.
                if (current?.config !== channel.config) return;

                await tx
                    .update(notificationChannels)
                    .set({ lastDelivery: { event, title, at: new Date().toISOString(), error } })
                    .where(isChannel);
            })
            // A message that arrived must not be sent again because this wasn't saved.
            .catch((cause) =>
                console.error(`[notifications] Could not save a delivery to ${channel.id}:`, cause),
            );

    try {
        await sendNotice(readChannelConfig(channel.config), channel.name, notice, signal);
    } catch (cause) {
        // Node leaves the message empty when none of a host's addresses answer.
        const error =
            cause instanceof Error && cause.message
                ? cause
                : new Error("The channel can't be reached.", { cause });

        // Cut short is not refused.
        if (!signal?.aborted) await keep(error.message);
        throw error;
    }

    await keep(null);
}

/** The organization's enabled channels that want this event. */
function channelsFor(
    db: Pick<Database, "select">,
    organizationId: string,
    event: NotificationEvent,
) {
    return db
        .select({ id: notificationChannels.id })
        .from(notificationChannels)
        .where(
            and(
                eq(notificationChannels.organizationId, organizationId),
                eq(notificationChannels.enabled, true),
                sql`${notificationChannels.events} @> ${JSON.stringify([event])}::jsonb`,
            ),
        );
}

/**
 * Queues one `SendNotification` per enabled channel that wants this deployment's outcome. Call it
 * after a deployment settles; it skips anything but ready or failed, and repeats are deduplicated.
 * Never throws, so a notification never fails a deployment.
 */
export async function notifyDeploymentSettled(db: Database, deploymentId: string) {
    try {
        const deployment = await loadSettledDeployment(db, deploymentId);
        const event = deployment && deploymentEvent(deployment.status);

        if (!event) return;

        const channels = await channelsFor(db, deployment.cluster.organizationId, event);

        if (!channels.length) return;

        await runWithJobStore(
            Effect.forEach(
                channels,
                ({ id }) => SendNotification.enqueue({ deploymentId, channelId: id }),
                { discard: true },
            ),
        );
    } catch (error) {
        console.error(`[notifications] Could not queue notifications for ${deploymentId}:`, error);
    }
}

/** The `SendNotification` job: deliver one deployment's outcome to one channel. */
export async function deliverNotification(
    db: Database,
    deploymentId: string,
    channelId: string,
    signal: AbortSignal,
) {
    const [channel] = await db
        .select()
        .from(notificationChannels)
        .where(eq(notificationChannels.id, channelId))
        .limit(1);

    // Removed or paused since it was queued.
    if (!channel?.enabled) return;

    const deployment = await loadSettledDeployment(db, deploymentId);
    const notice = deployment && deploymentNotice(deployment);

    if (!notice || deployment.cluster.organizationId !== channel.organizationId) return;

    await deliverNotice(db, channel, notice, signal);
}

/** Queues one `SendClusterNotification` per enabled channel that wants it. Throws, so the caller can try again. */
export async function queueClusterNotification(
    db: Pick<Database, "select">,
    clusterId: string,
    organizationId: string,
    { problem, issues, at }: ClusterHealth,
) {
    const channels = await channelsFor(db, organizationId, clusterEvent(problem));

    if (!channels.length) return;

    await runWithJobStore(
        Effect.forEach(
            channels,
            ({ id }) =>
                SendClusterNotification.enqueue({ clusterId, channelId: id, problem, issues, at }),
            { discard: true },
        ),
    );
}

/** The `SendClusterNotification` job: deliver one change in a cluster's health to one channel. */
export async function deliverClusterNotification(
    db: Database,
    notification: ClusterNotification,
    signal: AbortSignal,
) {
    // Joined on the organization, so a notification never leaves the one the cluster belongs to.
    const [row] = await db
        .select({
            channel: notificationChannels,
            cluster: { id: clusters.id, name: clusters.name },
            health: clusters.health,
        })
        .from(notificationChannels)
        .innerJoin(clusters, eq(clusters.organizationId, notificationChannels.organizationId))
        .where(
            and(
                eq(notificationChannels.id, notification.channelId),
                eq(clusters.id, notification.clusterId),
            ),
        )
        .limit(1);

    // Removed or paused since it was queued.
    if (!row?.channel.enabled) return;

    // A retry that comes after a newer change would report a state that has passed.
    if (row.health && row.health.at > notification.at) return;

    // Issues may have cleared since; the health of an older notification isn't saved yet.
    const issues = row.health?.at === notification.at ? row.health.issues : notification.issues;

    await deliverNotice(
        db,
        row.channel,
        clusterNotice(
            { ...row.cluster, problem: notification.problem },
            issues,
            new Date(notification.at),
        ),
        signal,
    );
}

/** Queues one `SendBackupNotification` per enabled channel that wants it. Throws, so the caller can try again. */
export async function queueBackupNotification(
    db: Pick<Database, "select">,
    backupId: string,
    problem: string | null,
    at: Date,
) {
    const [row] = await db
        .select({ organizationId: clusters.organizationId })
        .from(backups)
        .innerJoin(clusters, eq(clusters.id, backups.clusterId))
        .where(eq(backups.id, backupId));

    if (!row) return;

    const channels = await channelsFor(
        db,
        row.organizationId,
        problem ? "backup.failed" : "backup.recovered",
    );

    if (!channels.length) return;

    await runWithJobStore(
        Effect.forEach(
            channels,
            ({ id }) =>
                SendBackupNotification.enqueue({
                    backupId,
                    channelId: id,
                    problem,
                    at: at.toISOString(),
                }),
            { discard: true },
        ),
    );
}

/** The `SendBackupNotification` job: tell one channel that a backup stopped working, or works again. */
export async function deliverBackupNotification(
    db: Database,
    { backupId, channelId, problem, at }: BackupNotification,
    signal: AbortSignal,
) {
    // Joined on the organization, so a notification never leaves the one the backup belongs to.
    const [row] = await db
        .select({
            channel: notificationChannels,
            volume: backups.volume,
            resource: resources.name,
            cluster: { id: clusters.id, name: clusters.name },
        })
        .from(notificationChannels)
        .innerJoin(clusters, eq(clusters.organizationId, notificationChannels.organizationId))
        .innerJoin(backups, eq(backups.clusterId, clusters.id))
        .leftJoin(resources, eq(resources.id, backups.resourceId))
        .where(and(eq(notificationChannels.id, channelId), eq(backups.id, backupId)))
        .limit(1);

    // Removed or paused since it was queued.
    if (!row?.channel.enabled) return;

    await deliverNotice(db, row.channel, backupNotice(row, problem, new Date(at)), signal);
}

/** Queues one `SendCrashNotification` per enabled channel that wants it. Throws, so the caller can try again. */
export async function queueCrashNotification(
    db: Pick<Database, "select">,
    clusterId: string,
    resourceId: string,
    crashing: boolean,
    /** When it changed, in ISO 8601: the same each time it's queued, so a repeat is dropped. */
    at: string,
) {
    const [row] = await db
        .select({ organizationId: clusters.organizationId })
        .from(clusters)
        .where(eq(clusters.id, clusterId));

    if (!row) return;

    const channels = await channelsFor(
        db,
        row.organizationId,
        crashing ? "resource.crashing" : "resource.recovered",
    );

    if (!channels.length) return;

    await runWithJobStore(
        Effect.forEach(
            channels,
            ({ id }) =>
                SendCrashNotification.enqueue({
                    clusterId,
                    resourceId,
                    channelId: id,
                    crashing,
                    at,
                }),
            { discard: true },
        ),
    );
}

/** The `SendCrashNotification` job: tell one channel that a resource keeps restarting, or stopped doing so. */
export async function deliverCrashNotification(
    db: Database,
    { clusterId, resourceId, channelId, crashing, at }: CrashNotification,
    signal: AbortSignal,
) {
    // Joined on the organization, so a notification never leaves the one the resource belongs to.
    const [row] = await db
        .select({
            channel: notificationChannels,
            id: resources.id,
            name: resources.name,
            project: { id: projects.id, name: projects.name },
            environment: { id: environments.id, name: environments.name },
            cluster: clusters.name,
            crashLoops: clusters.crashLoops,
        })
        .from(notificationChannels)
        .innerJoin(clusters, eq(clusters.organizationId, notificationChannels.organizationId))
        .innerJoin(projects, eq(projects.clusterId, clusters.id))
        .innerJoin(resources, eq(resources.projectId, projects.id))
        .innerJoin(environments, eq(environments.id, resources.environmentId))
        .where(
            and(
                eq(notificationChannels.id, channelId),
                eq(clusters.id, clusterId),
                eq(resources.id, resourceId),
                // Clowder's own services have no project page to link to.
                sql`${projects.isInternal} is not true`,
            ),
        )
        .limit(1);

    // Removed or paused since it was queued.
    if (!row?.channel.enabled) return;

    // It stopped, was stopped or started again since. The change itself may not be saved yet.
    if ((row.crashLoops?.changed[resourceId] ?? "") > at) return;

    await deliverNotice(db, row.channel, crashNotice(row, crashing, new Date(at)), signal);
}
