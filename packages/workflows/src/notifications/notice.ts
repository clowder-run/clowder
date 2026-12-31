import { appUrl } from "@clowder/config/env";
import type { Database } from "@clowder/db";
import {
    clusters,
    type ClusterHealthProblem,
    deploymentLogs,
    type DeploymentMetadata,
    deployments,
    environments,
    type NotificationEvent,
    projects,
    resources,
} from "@clowder/db/schema/index";
import { desc, eq } from "drizzle-orm";
import { explainFailure, isBuild, LAST_LINES } from "../explain-failure";
import { describeIssues } from "../issue-text";

/** One message, rendered by each channel in its own format. */
export type Notice = {
    event: NotificationEvent | "test";
    tone: "success" | "failure" | "info";
    title: string;
    /** Why it failed, or the test's explanation. */
    detail: string | null;
    /** The deployment or cluster page; null without APP_URL, since a localhost link helps nobody. */
    url: string | null;
    facts: { label: string; value: string }[];
    at: Date;
    deployment: DeploymentSummary | null;
    /** Set when it's about a cluster's health; `problem` is null once it recovered. */
    cluster: { id: string; name: string; problem: ClusterHealthProblem | null } | null;
};

/** What generic webhooks receive about the deployment. */
export type DeploymentSummary = {
    id: string;
    kind: string;
    status: "ready" | "failed";
    error: string | null;
    cluster: { id: string; name: string };
    project: { id: string; name: string } | null;
    environment: { id: string; name: string } | null;
    resource: { id: string; name: string } | null;
    trigger: DeploymentMetadata["trigger"] | null;
    commit: { sha: string; message: string } | null;
    createdAt: string;
    finishedAt: string | null;
};

export type SettledDeployment = {
    id: string;
    name: string;
    status: string;
    error: string | null;
    /** The end of a failed build's log, which has its reason. */
    log?: string[];
    metadata: DeploymentMetadata | null;
    createdAt: Date;
    finishedAt: Date | null;
    cluster: { id: string; name: string; organizationId: string };
    resource: { id: string; name: string } | null;
    project: { id: string; name: string } | null;
    environment: { id: string; name: string } | null;
};

// Keyed by the deployment's job name.
function titles(name: string): [success: string, failure: string] {
    switch (name) {
        case "DeployResource":
            return ["{resource} deployed", "{resource} failed to deploy"];
        case "ProvisionCluster":
            return ["Cluster {cluster} is ready", "Setting up cluster {cluster} failed"];
        case "AddMachine":
            return ["Machine added to {cluster}", "Adding a machine to {cluster} failed"];
        case "UpdateUncloud":
            return ["Uncloud updated on {cluster}", "Updating Uncloud on {cluster} failed"];
        case "InitializeCluster":
            return [
                "Monitoring is ready on {cluster}",
                "Setting up monitoring on {cluster} failed",
            ];
        case "ProvisionSandbox":
            return ["Sandbox {resource} is running", "Deploying sandbox {resource} failed"];
        case "DestroySandbox":
            return ["Sandbox {resource} destroyed", "Destroying sandbox {resource} failed"];
        default:
            return ["Deployment finished", "Deployment failed"];
    }
}

const triggers: Record<DeploymentMetadata["trigger"], string> = {
    manual: "Manual",
    webhook: "Git push",
    poll: "Git push (polled)",
};

export async function loadSettledDeployment(
    db: Database,
    deploymentId: string,
): Promise<SettledDeployment | null> {
    const [row] = await db
        .select({
            id: deployments.id,
            name: deployments.name,
            status: deployments.status,
            error: deployments.error,
            metadata: deployments.metadata,
            createdAt: deployments.createdAt,
            finishedAt: deployments.finishedAt,
            cluster: {
                id: clusters.id,
                name: clusters.name,
                organizationId: clusters.organizationId,
            },
            resource: { id: resources.id, name: resources.name },
            project: { id: projects.id, name: projects.name },
            environment: { id: environments.id, name: environments.name },
        })
        .from(deployments)
        .innerJoin(clusters, eq(clusters.id, deployments.clusterId))
        .leftJoin(resources, eq(resources.id, deployments.resourceId))
        .leftJoin(projects, eq(projects.id, resources.projectId))
        .leftJoin(environments, eq(environments.id, resources.environmentId))
        .where(eq(deployments.id, deploymentId))
        .limit(1);

    if (!row) return null;

    if (row.status !== "failed" || !row.error || !isBuild(row.error)) return row;

    const lines = await db
        .select({ text: deploymentLogs.text })
        .from(deploymentLogs)
        .where(eq(deploymentLogs.deploymentId, deploymentId))
        .orderBy(desc(deploymentLogs.id))
        .limit(LAST_LINES);

    return { ...row, log: lines.map(({ text }) => text).toReversed() };
}

export function deploymentEvent(status: string): NotificationEvent | null {
    if (status === "ready") return "deployment.succeeded";

    if (status === "failed") return "deployment.failed";

    return null;
}

/** The error, after what it means: channels cut long messages at the end. */
function failureDetail({ error, log }: SettledDeployment) {
    if (!error) return "No reason was recorded.";

    const explanation = explainFailure(error, log);

    return explanation ? `${explanation.cause} ${explanation.fix}\n\n${error}` : error;
}

export function deploymentNotice(deployment: SettledDeployment): Notice | null {
    const event = deploymentEvent(deployment.status);

    if (!event) return null;
    const failed = event === "deployment.failed";
    const [success, failure] = titles(deployment.name);

    const title = (failed ? failure : success)
        .replace("{resource}", deployment.resource?.name ?? "A resource")
        .replace("{cluster}", deployment.cluster.name);

    const commit = deployment.metadata?.commit ?? null;
    const trigger = deployment.metadata?.trigger ?? null;
    const base = appUrl();

    const facts = [
        deployment.project && { label: "Project", value: deployment.project.name },
        deployment.environment && { label: "Environment", value: deployment.environment.name },
        { label: "Cluster", value: deployment.cluster.name },
        trigger && { label: "Trigger", value: triggers[trigger] },
        commit && {
            label: "Commit",
            value: `${commit.sha.slice(0, 7)} ${firstLine(commit.message)}`.trim(),
        },
        deployment.finishedAt && {
            label: "Duration",
            value: formatDuration(deployment.finishedAt.getTime() - deployment.createdAt.getTime()),
        },
    ].flatMap((fact) => (fact ? [fact] : []));

    return {
        event,
        tone: failed ? "failure" : "success",
        title,
        detail: failed ? failureDetail(deployment) : null,
        url: base ? new URL(`/deployments/${deployment.id}`, base).toString() : null,
        facts,
        at: deployment.finishedAt ?? new Date(),
        deployment: {
            id: deployment.id,
            kind: deployment.name,
            status: failed ? "failed" : "ready",
            error: deployment.error,
            cluster: { id: deployment.cluster.id, name: deployment.cluster.name },
            project: deployment.project,
            environment: deployment.environment,
            resource: deployment.resource,
            trigger,
            commit,
            createdAt: deployment.createdAt.toISOString(),
            finishedAt: deployment.finishedAt?.toISOString() ?? null,
        },
        cluster: null,
    };
}

export function clusterEvent(problem: ClusterHealthProblem | null): NotificationEvent {
    return problem ? "cluster.unhealthy" : "cluster.recovered";
}

/** Names the cluster in every title: some clients show nothing else of a message. */
function describeProblems(cluster: string, issues: readonly string[]) {
    const { title, detail } = describeIssues(`Cluster ${cluster}`, issues);

    return { title: issues.length === 1 ? `${cluster}: ${title}` : title, detail };
}

export function clusterNotice(
    cluster: NonNullable<Notice["cluster"]>,
    issues: readonly string[],
    at: Date,
): Notice {
    const base = appUrl();
    const name = `Cluster ${cluster.name}`;

    const { title, detail } =
        cluster.problem === "degraded"
            ? describeProblems(cluster.name, issues)
            : cluster.problem === "unreachable"
              ? {
                    title: `${name} is unreachable`,
                    detail: "It didn't answer Clowder's health check.",
                }
              : { title: `${name} recovered`, detail: "" };

    return {
        event: clusterEvent(cluster.problem),
        tone: cluster.problem ? "failure" : "success",
        title,
        detail: detail || null,
        url: base ? new URL(`/clusters/${cluster.id}`, base).toString() : null,
        facts: [],
        at,
        deployment: null,
        cluster,
    };
}

export function backupNotice(
    backup: { volume: string; resource: string | null; cluster: { id: string; name: string } },
    problem: string | null,
    at: Date,
): Notice {
    const base = appUrl();
    const name = backup.resource ?? backup.volume;

    return {
        event: problem ? "backup.failed" : "backup.recovered",
        tone: problem ? "failure" : "success",
        title: problem ? `Backing up ${name} failed` : `${name} is backed up again`,
        detail: problem,
        url: base ? new URL(`/clusters/${backup.cluster.id}?tab=backups`, base).toString() : null,
        facts: [
            { label: "Cluster", value: backup.cluster.name },
            { label: "Volume", value: backup.volume },
        ],
        at,
        deployment: null,
        cluster: null,
    };
}

export function crashNotice(
    resource: {
        id: string;
        name: string;
        project: { id: string; name: string };
        environment: { id: string; name: string };
        cluster: string;
    },
    crashing: boolean,
    at: Date,
): Notice {
    const base = appUrl();
    const { project, environment } = resource;

    const query = new URLSearchParams({
        node: resource.id,
        ...(environment.id !== project.id && { env: environment.id }),
        tab: "logs",
    });

    return {
        event: crashing ? "resource.crashing" : "resource.recovered",
        tone: crashing ? "failure" : "success",
        title: crashing
            ? `${resource.name} keeps restarting`
            : `${resource.name} stopped restarting`,
        detail: crashing
            ? "It starts, stops and is started again. Check its last log lines."
            : null,
        url: base ? new URL(`/projects/${project.id}/canvas?${query}`, base).toString() : null,
        facts: [
            { label: "Project", value: project.name },
            { label: "Environment", value: environment.name },
            { label: "Cluster", value: resource.cluster },
        ],
        at,
        deployment: null,
        cluster: null,
    };
}

export function testNotice(channelName: string): Notice {
    return {
        event: "test",
        tone: "info",
        title: "Test notification",
        detail: `${channelName} is set up. Notifications will show up here.`,
        url: appUrl() ?? null,
        facts: [],
        at: new Date(),
        deployment: null,
        cluster: null,
    };
}

function firstLine(text: string) {
    const line = text.split("\n", 1)[0]!.trim();

    return line.length > 72 ? `${line.slice(0, 71)}…` : line;
}

export function formatDuration(ms: number) {
    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);

    if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;

    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
