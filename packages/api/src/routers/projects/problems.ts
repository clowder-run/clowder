import { newestDeploymentFirst } from "@clowder/db/deployments";
import { RESOLVED_DAYS } from "@clowder/db/resolved-problems";
import {
    clusters,
    deployments,
    projects,
    resolvedProblems,
    resourceDeploymentInputs,
    resources,
    s3Buckets,
} from "@clowder/db/schema/index";
import { crashingResources } from "@clowder/workflows/crash-loops";
import { DISK_FULL, explainFailure, isBuild, LAST_LINES } from "@clowder/workflows/explain-failure";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { organizationProcedure } from "../..";
import { resourceIcon, resourceIconColumns } from "../../resources/icon";
import { shipsWhatFailed } from "../../resources/retry";

import {
    type Access,
    allowedEnvironmentColumns,
    allowedProjectsCondition,
    canAccessEnvironment,
    hasScopeIn,
    scope,
    type ScopeMeta,
} from "../../scopes";

const attemptJobs = ["DeployResource", "ProvisionSandbox", "DestroySandbox"];

const RESOLVED_LIMIT = 50;

const recent = sql`now() - make_interval(days => ${RESOLVED_DAYS})`;

const readResources: ScopeMeta = { domain: "resources", action: "read" };

const readProjects: ScopeMeta = { domain: "projects", action: "read" };

type IconRow = Parameters<typeof resourceIcon>[0] & { projectId: string; environmentId: string };

/** Its canvas and an uploaded icon's URL take reading the project, which reading resources doesn't include. */
function projectParts(access: Access, row: IconRow) {
    const canOpen = hasScopeIn(access, readProjects, row);

    return { canOpen, icon: canOpen ? resourceIcon(row) : null };
}

const resourceColumns = {
    id: resources.id,
    name: resources.name,
    projectId: projects.id,
    projectName: projects.name,
    environmentId: resources.environmentId,
    ...resourceIconColumns,
};

export const problemsRouter = {
    // The sidebar's notifications: resources whose latest deployment or bucket reconcile failed.
    listFailedResources: organizationProcedure
        .meta(scope("projects", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const latest = db
                .select({
                    id: deployments.id,
                    name: deployments.name,
                    status: deployments.status,
                    error: deployments.error,
                    spec: deployments.spec,
                    metadata: deployments.metadata,
                    createdAt: deployments.createdAt,
                })
                .from(deployments)
                .where(
                    and(
                        eq(deployments.resourceId, resources.id),
                        inArray(deployments.name, attemptJobs),
                    ),
                )
                .orderBy(newestDeploymentFirst)
                .limit(1)
                .as("latest");

            const rows = await db
                .select({
                    ...resourceColumns,
                    clusterId: projects.clusterId,
                    /** The job that failed; null for a bucket. */
                    job: latest.name,
                    isBucket: sql<boolean>`${s3Buckets.resourceId} is not null`,
                    // Buckets are reconciled, not deployed, so a failed one has no date.
                    failedAt: latest.createdAt,
                    deploymentId: latest.id,
                    error: latest.error,
                    failed: {
                        spec: latest.spec,
                        metadata: latest.metadata,
                        env: resourceDeploymentInputs.env,
                        prefix: resourceDeploymentInputs.prefix,
                        configFiles: resourceDeploymentInputs.configFiles,
                        recreate: resourceDeploymentInputs.recreate,
                    },
                    current: {
                        slug: resources.slug,
                        draftSpec: resources.draftSpec,
                        draftConfigFiles: resources.draftConfigFiles,
                        draftPulls: resources.draftPulls,
                        gitSource: resources.gitSource,
                        gitConnectionId: resources.gitConnectionId,
                        settings: resources.settings,
                        pendingDelete: resources.pendingDelete,
                        imported: resources.imported,
                    },
                })
                .from(resources)
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .leftJoin(s3Buckets, eq(s3Buckets.resourceId, resources.id))
                .leftJoinLateral(latest, sql`true`)
                .leftJoin(
                    resourceDeploymentInputs,
                    eq(resourceDeploymentInputs.deploymentId, latest.id),
                )
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        sql`${projects.isInternal} is not true`,
                        allowedProjectsCondition(access, projects.id),
                        sql`coalesce(${s3Buckets.status}, ${latest.status}) = 'failed'`,
                    ),
                )
                .orderBy(sql`${latest.createdAt} desc nulls last`);

            const visible = rows.filter((row) =>
                canAccessEnvironment(access, row.projectId, row.environmentId),
            );

            // A build's error only says which command failed; the end of its log says why.
            const builds = visible.flatMap(({ deploymentId, error }) =>
                deploymentId && error && isBuild(error) ? [deploymentId] : [],
            );

            const logs = new Map<string, string[]>();

            if (builds.length) {
                const { rows: lines } = await db.execute<{ id: string; text: string }>(sql`
                    select build.id, line.text
                    from ${deployments} build
                    cross join lateral (
                        select id, text from deployment_logs
                        where deployment_id = build.id order by id desc limit ${LAST_LINES}
                    ) line
                    where ${inArray(sql`build.id`, builds)}
                    order by line.id
                `);

                for (const { id, text } of lines) logs.set(id, [...(logs.get(id) ?? []), text]);
            }

            return visible.map(({ current, failed, error, iconVersion, ...row }) => {
                const cause =
                    explainFailure(error, logs.get(row.deploymentId ?? ""))?.cause ?? null;

                return {
                    ...row,
                    icon: resourceIcon({ ...row, iconVersion }),
                    // The texts are fixed, unlike the error, which may quote a value.
                    cause,
                    diskFull: cause === DISK_FULL,
                    /** What a retry has to send, so the audit log tells what it did. */
                    recreate: failed.recreate ?? false,
                    canReadLogs: hasScopeIn(access, readResources, row),
                    canRetry:
                        row.job === "DeployResource" &&
                        hasScopeIn(access, { domain: "resources", action: "deploy" }, row) &&
                        shipsWhatFailed(current, failed),
                };
            });
        }),

    // The sidebar's notifications link to the logs, so reading resources is what they take.
    listCrashingResources: organizationProcedure
        .meta(scope("resources", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const found = await db
                .select({ crashLoops: clusters.crashLoops })
                .from(clusters)
                .where(eq(clusters.organizationId, organizationId));

            const since = new Map(
                found.flatMap(({ crashLoops }) => [...crashingResources(crashLoops)]),
            );

            if (since.size === 0) return [];

            const rows = await db
                .select(resourceColumns)
                .from(resources)
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .where(
                    and(
                        inArray(resources.id, [...since.keys()]),
                        eq(clusters.organizationId, organizationId),
                        sql`${projects.isInternal} is not true`,
                        allowedProjectsCondition(access, projects.id),
                    ),
                )
                .orderBy(asc(resources.name));

            return rows.flatMap(({ iconVersion, ...row }) =>
                canAccessEnvironment(access, row.projectId, row.environmentId)
                    ? [
                          {
                              ...row,
                              ...projectParts(access, { ...row, iconVersion }),
                              since: new Date(since.get(row.id)!),
                          },
                      ]
                    : [],
            );
        }),

    // Failed deployments that a later one fixed, newest first.
    listFixedDeployments: organizationProcedure
        .meta(scope("projects", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const fixedLately = db
                .select({ id: deployments.resourceId })
                .from(deployments)
                .innerJoin(clusters, eq(clusters.id, deployments.clusterId))
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        eq(deployments.status, "ready"),
                        sql`${deployments.finishedAt} > ${recent}`,
                    ),
                );

            const attempts = db
                .select({
                    resourceId: deployments.resourceId,
                    name: deployments.name,
                    status: deployments.status,
                    finishedAt: deployments.finishedAt,
                    // Attempts share a run up to the one that worked.
                    run: sql<string>`count(*) filter (where ${deployments.status} = 'ready') over (
                        partition by ${deployments.resourceId} order by ${deployments.createdAt}
                        rows between unbounded preceding and 1 preceding
                    )`.as("run"),
                })
                .from(deployments)
                .innerJoin(clusters, eq(clusters.id, deployments.clusterId))
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        // All of their attempts: one may have been failing for longer than that.
                        inArray(deployments.resourceId, fixedLately),
                        inArray(deployments.name, attemptJobs),
                        inArray(deployments.status, ["ready", "failed"]),
                        isNotNull(deployments.finishedAt),
                    ),
                )
                .as("attempts");

            const failed = sql`${attempts.status} = 'failed'`;

            const startedAt = sql`min(${attempts.finishedAt}) filter (where ${failed})`.mapWith(
                deployments.finishedAt,
            );

            const fixedAt =
                sql`max(${attempts.finishedAt}) filter (where ${attempts.status} = 'ready')`.mapWith(
                    deployments.finishedAt,
                );

            const rows = await db
                .select({
                    ...resourceColumns,
                    job: sql<string>`(array_agg(${attempts.name} order by ${attempts.finishedAt}) filter (where ${failed}))[1]`,
                    startedAt,
                    resolvedAt: fixedAt,
                })
                .from(attempts)
                .innerJoin(resources, eq(resources.id, attempts.resourceId))
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .where(
                    and(
                        sql`${projects.isInternal} is not true`,
                        allowedEnvironmentColumns(access, projects.id, resources.environmentId),
                    ),
                )
                .groupBy(resources.id, projects.id, attempts.run)
                .having(sql`${startedAt} is not null and ${fixedAt} > ${recent}`)
                .orderBy(desc(fixedAt))
                .limit(RESOLVED_LIMIT);

            return rows.map(({ iconVersion, ...row }) => ({
                ...row,
                icon: resourceIcon({ ...row, iconVersion }),
            }));
        }),

    // Crash loops that are over, newest first. Takes what `listCrashingResources` does.
    listResolvedCrashes: organizationProcedure
        .meta(scope("resources", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const rows = await db
                .select({
                    ...resourceColumns,
                    startedAt: resolvedProblems.startedAt,
                    resolvedAt: resolvedProblems.resolvedAt,
                })
                .from(resolvedProblems)
                .innerJoin(resources, eq(resources.id, resolvedProblems.resourceId))
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        sql`${projects.isInternal} is not true`,
                        sql`${resolvedProblems.resolvedAt} > ${recent}`,
                        allowedEnvironmentColumns(access, projects.id, resources.environmentId),
                    ),
                )
                .orderBy(desc(resolvedProblems.resolvedAt))
                .limit(RESOLVED_LIMIT);

            return rows.map(({ iconVersion, ...row }) => ({
                ...row,
                ...projectParts(access, { ...row, iconVersion }),
            }));
        }),
};
