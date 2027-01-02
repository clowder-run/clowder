import { Job } from "effect-mq";
import { Schema } from "effect";

const payload = Schema.Struct({
    clusterId: Schema.String,
    // InitializationRequestedAt ISO string. Makes the job id deterministic
    // per request so retries and outbox recovery are idempotent.
    requestId: Schema.String,
});

export const InitializeCluster: Job.Job<
    "InitializeCluster",
    typeof payload,
    Schema.Void,
    Schema.Never
> = Job.make("InitializeCluster", {
    payload,
    success: Schema.Void,
    idempotencyKey: ({ clusterId, requestId }) => `${clusterId}:${requestId}`,
    metadata: ({ clusterId, requestId }) => ({
        clusterId,
        requestId,
    }),
    queue: "initialize",
    defaults: {
        attempts: 5,
        backoff: { type: "exponential", delay: "30 seconds" },
        timeout: "15 minutes",
        keep: {
            completed: { age: "1 day" },
            failed: { age: "30 days" },
        },
    },
});

const rolloutPayload = Schema.Struct({
    clusterId: Schema.String,
    // MONITORING_VERSION of the worker that queued it.
    version: Schema.Number,
});

// Its own queue, so workers from before versioned rollouts never claim one.
export const RollOutMonitoring: Job.Job<
    "RollOutMonitoring",
    typeof rolloutPayload,
    Schema.Void,
    Schema.Never
> = Job.make("RollOutMonitoring", {
    payload: rolloutPayload,
    success: Schema.Void,
    idempotencyKey: ({ clusterId, version }) => `${clusterId}:v${version}`,
    queue: "monitoring",
    defaults: {
        attempts: 5,
        backoff: { type: "exponential", delay: "30 seconds" },
        timeout: "15 minutes",
        keep: {
            // The version is stored before completing, so a finished job is never needed again; a
            // short window lets the sweep re-queue a cluster an older worker re-initialized.
            completed: { age: "1 minute" },
            // Short, so the outbox sweep re-queues a cluster that was unreachable.
            failed: { age: "1 hour" },
        },
    },
});

const resourcePayload = Schema.Struct({ deploymentId: Schema.String });

export const DeployResource: Job.Job<
    "DeployResource",
    typeof resourcePayload,
    Schema.Void,
    Schema.Never
> = Job.make("DeployResource", {
    payload: resourcePayload,
    success: Schema.Void,
    idempotencyKey: ({ deploymentId }) => deploymentId,
    queue: "deploy",
    defaults: {
        // No retries: a failed deployment stays failed until the user redeploys.
        attempts: 1,
        // Building images comes first; the deploy itself is limited to 15 minutes.
        timeout: "60 minutes",
        keep: {
            completed: { age: "1 day" },
            failed: { age: "30 days" },
        },
    },
});

const bucketPayload = Schema.Struct({
    resourceId: Schema.String,
    // The bucket row's requested_at ISO string; each retry or deletion is a new job.
    requestId: Schema.String,
});

// Provisions or deletes a bucket resource, depending on the bucket row's status.
export const ReconcileBucket: Job.Job<
    "ReconcileBucket",
    typeof bucketPayload,
    Schema.Void,
    Schema.Never
> = Job.make("ReconcileBucket", {
    payload: bucketPayload,
    success: Schema.Void,
    idempotencyKey: ({ resourceId, requestId }) => `${resourceId}:${requestId}`,
    queue: "buckets",
    defaults: {
        attempts: 3,
        backoff: { type: "exponential", delay: "10 seconds" },
        timeout: "2 minutes",
        keep: {
            completed: { age: "1 day" },
            failed: { age: "30 days" },
        },
    },
});

const sandboxDefaults = {
    // No retries: the attempt's deployment shows why it failed, and Retry starts a new one.
    attempts: 1,
    // Pulling an image and installing SSH on a new machine takes a while.
    timeout: "15 minutes",
    keep: {
        completed: { age: "1 day" },
        failed: { age: "30 days" },
    },
} as const;

// Each attempt is its own `ProvisionSandbox` deployment of the sandbox.
export const ProvisionSandbox: Job.Job<
    "ProvisionSandbox",
    typeof resourcePayload,
    Schema.Void,
    Schema.Never
> = Job.make("ProvisionSandbox", {
    payload: resourcePayload,
    success: Schema.Void,
    idempotencyKey: ({ deploymentId }) => deploymentId,
    queue: "sandboxes",
    defaults: sandboxDefaults,
});

// Each attempt is its own `DestroySandbox` deployment of the sandbox.
export const DestroySandbox: Job.Job<
    "DestroySandbox",
    typeof resourcePayload,
    Schema.Void,
    Schema.Never
> = Job.make("DestroySandbox", {
    payload: resourcePayload,
    success: Schema.Void,
    idempotencyKey: ({ deploymentId }) => deploymentId,
    queue: "sandboxes",
    defaults: sandboxDefaults,
});

const emptyPayload = Schema.Struct({});

// Periodic check that queues `DestroySandbox` for sandboxes whose `expires_at` has passed.
export const ReapSandboxes: Job.Job<
    "ReapSandboxes",
    typeof emptyPayload,
    Schema.Void,
    Schema.Never
> = Job.make("ReapSandboxes", {
    payload: emptyPayload,
    success: Schema.Void,
    // Separate from `sandboxes` so slow provision/destroy jobs never delay expiry checks.
    queue: "sandbox-reap",
    defaults: {
        // The next tick is the retry.
        attempts: 1,
        timeout: "2 minutes",
        keep: {
            completed: { age: "1 hour" },
            failed: { age: "7 days" },
        },
    },
});

// Notifies organizations when a cluster becomes unhealthy or recovers. Runs every minute from a schedule.
export const WatchClusters: Job.Job<
    "WatchClusters",
    typeof emptyPayload,
    Schema.Void,
    Schema.Never
> = Job.make("WatchClusters", {
    payload: emptyPayload,
    success: Schema.Void,
    // Separate from `health`, whose bucket scans can take minutes.
    queue: "cluster-health",
    defaults: {
        // The next tick is the retry.
        attempts: 1,
        timeout: "1 minute",
        keep: {
            completed: { age: "1 hour" },
            failed: { age: "7 days" },
        },
    },
});

// Counts this install on clowder.run. Runs once a day from a schedule.
export const PingInstance: Job.Job<"PingInstance", typeof emptyPayload, Schema.Void, Schema.Never> =
    Job.make("PingInstance", {
        payload: emptyPayload,
        success: Schema.Void,
        queue: "instance-ping",
        defaults: {
            // A retry could count the install twice.
            attempts: 1,
            timeout: "1 minute",
            keep: {
                completed: { age: "1 hour" },
                failed: { age: "7 days" },
            },
        },
    });

// The hourly schedule checks everything; a manual run from the cluster page passes its cluster, and
// saving an S3 connection passes that.
const healthCheckPayload = Schema.Struct({
    clusterId: Schema.optional(Schema.String),
    s3ConnectionId: Schema.optional(Schema.String),
});

// Periodic checks (bucket usage, cluster and S3 connection health). Runs hourly from a schedule,
// or on demand for one of them through `queueClusterHealthCheck` and `queueS3ConnectionTest`.
export const HealthCheck: Job.Job<
    "HealthCheck",
    typeof healthCheckPayload,
    Schema.Void,
    Schema.Never
> = Job.make("HealthCheck", {
    payload: healthCheckPayload,
    success: Schema.Void,
    queue: "health",
    defaults: {
        // The next tick is the retry.
        attempts: 1,
        timeout: "10 minutes",
        keep: {
            completed: { age: "1 day" },
            failed: { age: "7 days" },
        },
    },
});

// Without a connection, every Git connection is checked.
const watchPayload = Schema.Struct({ connectionId: Schema.optional(Schema.String) });

// Polls Git-bound resources with auto-deploy on and deploys pushes to their watched directory.
// Runs every minute from a schedule, and for one connection when its push webhook fires.
export const WatchGitSources: Job.Job<
    "WatchGitSources",
    typeof watchPayload,
    Schema.Void,
    Schema.Never
> = Job.make("WatchGitSources", {
    payload: watchPayload,
    success: Schema.Void,
    queue: "git",
    defaults: {
        // The next tick is the retry.
        attempts: 1,
        timeout: "5 minutes",
        keep: {
            completed: { age: "1 hour" },
            failed: { age: "7 days" },
        },
    },
});

export const ProvisionCluster: Job.Job<
    "ProvisionCluster",
    typeof resourcePayload,
    Schema.Void,
    Schema.Never
> = Job.make("ProvisionCluster", {
    // Each attempt is its own `ProvisionCluster` deployment of the cluster being set up.
    payload: resourcePayload,
    success: Schema.Void,
    idempotencyKey: ({ deploymentId }) => deploymentId,
    queue: "provision",
    defaults: {
        // No retries: SSH and server problems need the user, and a retry may need a reset.
        attempts: 1,
        // Installing Docker and issuing the sidecar's certificate can take several minutes.
        timeout: "20 minutes",
        keep: {
            completed: { age: "1 day" },
            failed: { age: "30 days" },
        },
    },
});

// Its own queue, so workers from before Clowder updated Uncloud never claim one.
export const UpdateUncloud: Job.Job<
    "UpdateUncloud",
    typeof resourcePayload,
    Schema.Void,
    Schema.Never
> = Job.make("UpdateUncloud", {
    // Each attempt is its own `UpdateUncloud` deployment of the cluster.
    payload: resourcePayload,
    success: Schema.Void,
    idempotencyKey: ({ deploymentId }) => deploymentId,
    queue: "uncloud-updates",
    defaults: {
        // No retries: a machine that didn't come back needs the user.
        attempts: 1,
        // Machines are updated one at a time, about a minute each.
        timeout: "2 hours",
        keep: {
            completed: { age: "1 day" },
            failed: { age: "30 days" },
        },
    },
});

// Its own queue, so workers from before machines could be added never claim one.
export const AddMachine: Job.Job<"AddMachine", typeof resourcePayload, Schema.Void, Schema.Never> =
    Job.make("AddMachine", {
        // Each attempt is its own `AddMachine` deployment of the cluster's pending machine.
        payload: resourcePayload,
        success: Schema.Void,
        idempotencyKey: ({ deploymentId }) => deploymentId,
        queue: "machines",
        defaults: {
            // No retries: SSH and server problems need the user.
            attempts: 1,
            // Installing Docker, then pulling the sidecar, Caddy and Alloy on the new machine.
            timeout: "30 minutes",
            keep: {
                completed: { age: "1 day" },
                failed: { age: "30 days" },
            },
        },
    });

const deliveryDefaults = {
    attempts: 5,
    backoff: { type: "exponential", delay: "15 seconds" },
    timeout: "30 seconds",
    keep: {
        // Long enough that a repeated settle for the same deployment is deduplicated.
        completed: { age: "1 day" },
        failed: { age: "7 days" },
    },
} as const;

const notificationPayload = Schema.Struct({
    deploymentId: Schema.String,
    channelId: Schema.String,
});

// One per channel, so a channel that's down retries without repeating the message elsewhere.
export const SendNotification: Job.Job<
    "SendNotification",
    typeof notificationPayload,
    Schema.Void,
    Schema.Never
> = Job.make("SendNotification", {
    payload: notificationPayload,
    success: Schema.Void,
    idempotencyKey: ({ deploymentId, channelId }) => `${deploymentId}:${channelId}`,
    queue: "notifications",
    defaults: deliveryDefaults,
});

const clusterNotificationPayload = Schema.Struct({
    clusterId: Schema.String,
    channelId: Schema.String,
    /** Null when it recovered. */
    problem: Schema.NullOr(Schema.Literals(["degraded", "unreachable"])),
    issues: Schema.Array(Schema.String),
    /** When it was noticed, in ISO 8601. */
    at: Schema.String,
});

export type ClusterNotification = typeof clusterNotificationPayload.Type;

// `SendNotification` for a cluster's health. It carries what was found, since that may have changed by delivery.
export const SendClusterNotification: Job.Job<
    "SendClusterNotification",
    typeof clusterNotificationPayload,
    Schema.Void,
    Schema.Never
> = Job.make("SendClusterNotification", {
    payload: clusterNotificationPayload,
    success: Schema.Void,
    idempotencyKey: ({ clusterId, channelId, at }) => `${clusterId}:${at}:${channelId}`,
    queue: "notifications",
    defaults: deliveryDefaults,
});

const crashNotificationPayload = Schema.Struct({
    clusterId: Schema.String,
    resourceId: Schema.String,
    channelId: Schema.String,
    /** False once it runs again. */
    crashing: Schema.Boolean,
    at: Schema.String,
});

export type CrashNotification = typeof crashNotificationPayload.Type;

export const SendCrashNotification: Job.Job<
    "SendCrashNotification",
    typeof crashNotificationPayload,
    Schema.Void,
    Schema.Never
> = Job.make("SendCrashNotification", {
    payload: crashNotificationPayload,
    success: Schema.Void,
    idempotencyKey: ({ resourceId, channelId, crashing, at }) =>
        `${resourceId}:${crashing}:${at}:${channelId}`,
    queue: "notifications",
    defaults: deliveryDefaults,
});

const syncBackupsPayload = Schema.Struct({ clusterId: Schema.optional(Schema.String) });

// Hands every cluster's backup agents their plan and stores what they did. Runs every minute from
// a schedule, and for one cluster right after its backups change.
export const SyncBackups: Job.Job<
    "SyncBackups",
    typeof syncBackupsPayload,
    Schema.Void,
    Schema.Never
> = Job.make("SyncBackups", {
    payload: syncBackupsPayload,
    success: Schema.Void,
    queue: "backups",
    defaults: {
        // The next tick is the retry.
        attempts: 1,
        timeout: "15 minutes",
        keep: {
            completed: { age: "1 hour" },
            failed: { age: "7 days" },
        },
    },
});

const backupNotificationPayload = Schema.Struct({
    backupId: Schema.String,
    channelId: Schema.String,
    // Null once it's fine again.
    problem: Schema.NullOr(Schema.String),
    at: Schema.String,
});

export type BackupNotification = typeof backupNotificationPayload.Type;

export const SendBackupNotification: Job.Job<
    "SendBackupNotification",
    typeof backupNotificationPayload,
    Schema.Void,
    Schema.Never
> = Job.make("SendBackupNotification", {
    payload: backupNotificationPayload,
    success: Schema.Void,
    idempotencyKey: ({ backupId, channelId, at }) => `${backupId}:${at}:${channelId}`,
    queue: "notifications",
    defaults: deliveryDefaults,
});
