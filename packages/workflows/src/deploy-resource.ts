import type { Database } from "@clowder/db";
import { kubernetesCredentials } from "@clowder/db/clusters";
import {
    appendDeploymentLog,
    DeploymentError,
    getDeploymentByJobId,
    type DeploymentAttempt,
} from "@clowder/db/deployments";
import {
    ComposeVariableError,
    resourceEnvOrEmpty,
    UnreadableVariablesError,
    type ResourceIdentity,
    type VariableReferences,
} from "@clowder/uncloud/compose";
import type { CheckoutSource } from "@clowder/uncloud/build";
import { deployToUncloud } from "@clowder/uncloud/deploy";
import { previewCompose } from "@clowder/uncloud/preview";
import { dropClaimCards, keepClaims } from "@clowder/db/volumes";
import { kubernetesClient } from "@clowder/kubernetes/client";
import { deployToKubernetes } from "@clowder/kubernetes/deploy";
import { environmentNamespace } from "@clowder/kubernetes/manifests";
import { YAMLParseError } from "yaml";
import {
    referencedResourceIds,
    referenceTargets,
    resolveManifestReferences,
    resolveReferences,
} from "./references";

export const RESOURCE_FAILURE_MESSAGE =
    "Resource deployment failed. Check its configuration and that Clowder can reach the cluster, then retry.";

export async function deployResource(
    db: Database,
    deploymentId: string,
    signal: AbortSignal,
    checkout: CheckoutSource,
) {
    let step = "Loading deployment input.";

    const log = (text: string, level: "info" | "debug" | "error" = "info", event = "step") =>
        appendDeploymentLog(db, deploymentId, text, { level, event });

    try {
        signal.throwIfAborted();
        const deployment = await getDeploymentByJobId(db, deploymentId);

        if (
            !deployment ||
            deployment.name !== "DeployResource" ||
            !deployment.resourceId ||
            !["queued", "running"].includes(deployment.status)
        )
            return;

        const lock = await db.$client.connect();
        let closing: Promise<void> | undefined;
        const close = () => (closing ??= lock.end());

        try {
            const backend = await lock.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

            // A waiting statement keeps its snapshot, and vacuum can't clean the database past it.
            await lock.query("SET lock_timeout = '10s'");

            const waitForLock = async (query: string, key: string) => {
                for (;;) {
                    signal.throwIfAborted();

                    try {
                        await lock.query(query, [key]);

                        return;
                    } catch (error) {
                        // 55P03: lock_timeout ended this wait. Locks already taken stay held.
                        if (!(error instanceof Error && "code" in error && error.code === "55P03"))
                            throw error;
                    }
                }
            };

            // Session advisory locks, held until the session closes. Keys are taken in sorted order,
            // so two deploys waiting on overlapping keys can never deadlock.
            const acquire = async (keys: string[], shared = false) => {
                let cancelling: Promise<void> | undefined;

                const cancel = () => {
                    // A socket close alone does not wake PostgreSQL's advisory-lock wait.
                    cancelling = db.$client
                        .query("SELECT pg_cancel_backend($1)", [backend.rows[0]!.pid])
                        .then(() => {}, close);
                };

                signal.throwIfAborted();
                signal.addEventListener("abort", cancel, { once: true });

                try {
                    // Old workers (before split locking) take the whole cluster exclusively. Taking
                    // it shared still serializes against them during a rolling update, while newer
                    // workers keep deploying different resources in parallel with each other.
                    await waitForLock(
                        "SELECT pg_advisory_lock_shared(hashtextextended($1, 0))",
                        `stoat:resource-deploy:${deployment.clusterId}`,
                    );

                    for (const key of [...new Set(keys)].toSorted())
                        await waitForLock(
                            `SELECT pg_advisory_lock${shared ? "_shared" : ""}(hashtextextended($1, 0))`,
                            `stoat:resource-deploy:${deployment.clusterId}:${key}`,
                        );
                } finally {
                    // Once acquired, keep the lock until the sidecar stream has drained on abort.
                    signal.removeEventListener("abort", cancel);
                    await cancelling;
                }

                signal.throwIfAborted();
            };

            // Deploys of one resource run one at a time; other resources on the cluster don't wait.
            step = "Waiting for this resource's previous deployment.";
            await acquire([`resource:${deployment.resourceId}`]);

            // Claim after locking, so a cancellation while acquiring the lock wins.
            const claimed = await db.$client.query(
                `UPDATE deployments SET status = 'running', progress = 0, error = NULL, finished_at = NULL, updated_at = now()
                 WHERE id = $1 AND status IN ('queued', 'running') RETURNING id`,
                [deploymentId],
            );

            if (!claimed.rowCount) return;
            step = "Loading deployment input.";
            await log(step);

            const saved = await db.query.resourceDeploymentInputs.findFirst({
                where: { deploymentId },
            });

            const cluster = await db.query.clusters.findFirst({
                columns: { kind: true },
                where: { id: deployment.clusterId },
            });

            if (!saved || !cluster || !deployment.spec) throw new Error(RESOURCE_FAILURE_MESSAGE);

            // Deploying without them would start the services with blank values.
            if (saved.env === null) {
                const { message } = new UnreadableVariablesError();

                await log(message, "error", "attempt-failed");
                throw new DeploymentError(message);
            }

            const input = { ...saved, env: saved.env };
            const savedSpec = deployment.spec;
            const resourceId = deployment.resourceId;
            signal.throwIfAborted();

            const {
                rows: [identity],
            } = await db.$client.query<
                ResourceIdentity & {
                    environmentId: string;
                    namespace: string | null;
                    groupId: string | null;
                    preview: boolean;
                    imported: boolean;
                }
            >(
                `SELECT r.id AS "resourceId", r.name AS "resourceName",
                        p.id AS "projectId", p.name AS "projectName",
                        r.environment_id AS "environmentId", e.namespace, r.group_id AS "groupId",
                        e.pull_request IS NOT NULL AS preview, r.imported
                 FROM resources r JOIN projects p ON p.id = r.project_id
                 JOIN environments e ON e.id = r.environment_id
                 WHERE r.id = $1`,
                [resourceId],
            );

            // The last line behind the API's checks: an imported workload is only shown, and
            // deploying it would take over what something else runs.
            if (identity?.imported) {
                const reason = `"${identity.resourceName}" is imported from the cluster. Clowder never deploys it.`;

                await log(reason, "error", "attempt-failed");
                throw new DeploymentError(reason);
            }

            const deployedSpec = identity?.preview ? previewCompose(savedSpec) : savedSpec;

            const referencedIds = referencedResourceIds(input.env);

            const targets = referencedIds.length
                ? await referenceTargets(db, deployment.clusterId, referencedIds)
                : [];

            const attempt: DeploymentAttempt = {
                deploymentId,
                clusterId: deployment.clusterId,
                resourceId,
                spec: deployedSpec,
                signal,
                log,
                setStep: (next) => {
                    step = next;
                },
                acquire,
                setProgress: async (percent) => {
                    await db.$client.query(
                        "UPDATE deployments SET progress = $2 WHERE id = $1 AND status = 'running' AND progress < $2",
                        [deploymentId, percent],
                    );
                },
            };

            let engine: string | undefined;

            switch (cluster.kind) {
                case "uncloud":
                    ({ engine } = await deployToUncloud(
                        db,
                        attempt,
                        input,
                        identity,
                        {
                            sources: [deployedSpec, input.env].concat(
                                // Drafts too: a reference can resolve from a service only the draft has yet.
                                targets.map(
                                    (target) =>
                                        `${target.spec}\n${target.draftSpec ?? ""}\n${resourceEnvOrEmpty(target)}`,
                                ),
                            ),
                            resolve: (domain) =>
                                resolveReferences(input.env, targets, domain, resourceId),
                        },
                        checkout,
                    ));
                    break;
                case "kubernetes": {
                    const credentials = await kubernetesCredentials(db, deployment.clusterId);

                    if (!credentials || !identity) throw new Error(RESOURCE_FAILURE_MESSAGE);

                    step = "Resolving variable references.";
                    let references: VariableReferences;

                    try {
                        references = await resolveManifestReferences(
                            db,
                            deployment.clusterId,
                            resourceId,
                            deployedSpec,
                        );
                    } catch (error) {
                        if (!(error instanceof ComposeVariableError)) throw error;
                        await log(error.message, "error", "attempt-failed");
                        throw new DeploymentError(error.message);
                    }

                    const namespace = environmentNamespace(
                        identity.environmentId,
                        identity.namespace,
                    );

                    const defined = await deployToKubernetes(
                        attempt,
                        kubernetesClient(credentials),
                        namespace,
                        references,
                        input.recreate,
                        {
                            // Claims the manifests dropped become volume cards.
                            keep: async (claims) => {
                                if (!claims.length) return;

                                step = "Keeping the volumes the manifests dropped.";
                                await db.transaction(async (tx) => {
                                    const owner = await tx.query.resources.findFirst({
                                        columns: {
                                            projectId: true,
                                            environmentId: true,
                                            groupId: true,
                                        },
                                        where: { id: resourceId },
                                    });

                                    await keepClaims(
                                        tx,
                                        deployment.clusterId,
                                        owner ?? identity,
                                        namespace,
                                        claims,
                                    );
                                });
                            },
                            existing: async (resourceIds) =>
                                new Set(
                                    (
                                        await db.$client.query<{ id: string }>(
                                            // Labels are text: a hand-written one that isn't a UUID matches nothing.
                                            "SELECT id FROM resources WHERE id::text = ANY($1::text[])",
                                            [resourceIds],
                                        )
                                    ).rows.map((row) => row.id),
                                ),
                        },
                    );

                    // Claims the manifests define again, or now use, leave their cards.
                    step = "Updating the volume cards.";
                    await db.transaction((tx) =>
                        dropClaimCards(
                            tx,
                            deployment.clusterId,
                            identity.projectId,
                            namespace,
                            defined,
                        ),
                    );
                    break;
                }

                default: {
                    // The column is plain text, so a kind this worker doesn't know must not report success.
                    const reason = `Clowder can't deploy to "${String(cluster.kind)}" clusters.`;

                    await log(reason, "error", "attempt-failed");
                    throw new DeploymentError(reason);
                }
            }

            // Publish the captured source and ready status together, before releasing
            // the cluster lock. Cancellation wins without overwriting newer drafts.
            step = "Saving the deployed Compose snapshot.";
            await db.$client.query(
                `WITH ready AS (
                    UPDATE deployments SET status = 'ready', progress = 100, error = NULL, finished_at = now(), updated_at = now()
                    WHERE id = $1 AND status = 'running' RETURNING resource_id
                ), published AS (
                    UPDATE resources SET spec = $2, updated_at = now(),
                        -- x-clowder.engine forces the resource to be a database of that engine.
                        type = CASE WHEN $3::text IS NULL THEN type ELSE 'database' END,
                        settings = CASE WHEN $3::text IS NULL THEN settings
                            ELSE coalesce(settings, '{}'::jsonb) || jsonb_build_object('engine', $3::text) END
                    WHERE id IN (SELECT resource_id FROM ready) RETURNING id
                )
                INSERT INTO deployment_logs (deployment_id, text, metadata, created_at)
                SELECT $1, 'Resource deployment is ready.', '{"level":"info","event":"ready"}'::jsonb, now()
                FROM published`,
                [deploymentId, savedSpec, engine ?? null],
            );
        } finally {
            try {
                // Closing the dedicated session releases its advisory lock (or pending wait).
                await close();
            } finally {
                lock.release(true);
            }
        }
    } catch (error) {
        if (!signal.aborted) {
            const position = error instanceof YAMLParseError ? error.linePos?.[0] : undefined;

            const reason =
                error instanceof DeploymentError
                    ? error.message
                    : error instanceof YAMLParseError
                      ? `Invalid Compose YAML: ${error.code}${position ? ` at line ${position.line}, column ${position.col}` : ""}.`
                      : `Attempt failed: ${step}`;

            // Whoever throws DeploymentError has already logged it.
            if (!(error instanceof DeploymentError))
                await log(reason, "error", "attempt-failed").catch(() => {});
            await db.$client
                .query(
                    "UPDATE deployments SET error = $2, updated_at = now() WHERE id = $1 AND status IN ('queued', 'running')",
                    [deploymentId, reason],
                )
                .catch(() => {});
        }

        // Includes DB, YAML parser, transport, and cleanup errors. No raw cause reaches effect-mq.
        throw new Error(RESOURCE_FAILURE_MESSAGE);
    }
}
