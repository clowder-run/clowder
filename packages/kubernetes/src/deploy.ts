import { setTimeout as delay } from "node:timers/promises";
import { DeploymentError, type DeploymentAttempt } from "@clowder/db/deployments";
import {
    applyObject,
    assertOwnable,
    deleteObject,
    discovery,
    ensureNamespace,
    keepJobTemplate,
    labelledNames,
    prunableTypes,
    resolveTypes,
    resourceKey,
    type ResourceType,
} from "./apply";
import { definesClaim, keepClaimTemplates, labelClaim, namespaceClaims } from "./claims";
import { KubernetesApiError, type KubernetesClient } from "./client";
import { resourceRoutes } from "./gateways";
import {
    ManifestError,
    objectName,
    parseManifests,
    prepareObjects,
    WORKLOAD_KINDS,
    type KubernetesObject,
} from "./manifests";
import { podProblems, resourcePods } from "./pods";
import { applyReferences } from "./references";
import { restartWorkload, waitForRollout } from "./rollout";

// StatefulSets and DaemonSets have no deadline of their own; Deployments usually fail sooner.
const ROLLOUT_TIMEOUT_MS = 10 * 60_000;

// How long a deploy waits for Gateway controllers to report on its HTTPRoutes.
const ROUTE_STATUS_TIMEOUT_MS = 30_000;

// Pods get 30s to stop by default; this leaves room for longer grace periods.
const DELETE_TIMEOUT_MS = 5 * 60_000;

// Pruning one would delete its volume's data.
const KEPT_KINDS = new Set(["PersistentVolumeClaim"]);

const K8S_CONCURRENCY = 10;

async function runBounded<T>(
    items: readonly T[],
    concurrency: number,
    run: (item: T, index: number) => Promise<void>,
) {
    if (items.length === 0) return;

    let next = 0;
    let firstError: Error | undefined;

    const worker = async () => {
        while (!firstError && next < items.length) {
            const index = next++;
            const item = items[index];

            if (item === undefined) return;

            try {
                await run(item, index);
            } catch (error) {
                firstError ??= error instanceof Error ? error : new Error(String(error));

                return;
            }
        }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));

    if (firstError) throw firstError;
}

/** What the worker records about a resource's PersistentVolumeClaims while it deploys. */
export type ClaimRecords = {
    /** Gets the resource's claims its manifests no longer define, before anything is pruned. */
    keep: (claims: string[]) => Promise<void>;
    /** The ones of `resourceIds` that still exist: a claim labelled with one is never taken over. */
    existing: (resourceIds: string[]) => Promise<Set<string>>;
};

// Without records, nothing is kept and every resource a label names counts as existing.
const UNRECORDED: ClaimRecords = {
    keep: async () => {},
    existing: async (resourceIds) => new Set(resourceIds),
};

/**
 * Every kind the cluster serves, not just those a resource's manifests name: a failed deploy may
 * have left any of them. PersistentVolumeClaims are left out.
 */
async function removableTypes(client: KubernetesClient, signal?: AbortSignal, namespace?: string) {
    return (await prunableTypes(client, signal, namespace)).filter(
        (type) => !KEPT_KINDS.has(type.kind),
    );
}

/** The objects Clowder applied for a resource, by type. */
function appliedObjects(
    client: KubernetesClient,
    types: ResourceType[],
    namespace: string,
    resourceId: string,
    signal?: AbortSignal,
) {
    return Promise.all(
        types.map(async (type) => ({
            type,
            names: await labelledNames(client, type, namespace, resourceId, signal),
        })),
    );
}

/**
 * Waits a little for the Gateways' controllers to report on the resource's HTTPRoutes, then logs
 * warnings for routes they rejected or can't send anywhere, and for parents that never reported.
 * Lines starting with "Warning:" show as warnings; they don't fail the deploy, which did apply.
 */
async function checkRoutes(
    client: KubernetesClient,
    namespace: string,
    resourceId: string,
    log: DeploymentAttempt["log"],
    signal: AbortSignal,
) {
    const deadline = Date.now() + ROUTE_STATUS_TIMEOUT_MS;
    let routes = await resourceRoutes(client, namespace, resourceId, signal);

    while (routes.some((route) => route.waiting.length) && Date.now() < deadline) {
        await delay(2_000, undefined, { signal });
        routes = await resourceRoutes(client, namespace, resourceId, signal);
    }

    for (const { name, problems, waiting } of routes) {
        for (const problem of problems) await log(`Warning: HTTPRoute/${name} ${problem}`);

        for (const gateway of waiting)
            await log(
                `Warning: Gateway ${gateway} hasn't reported on HTTPRoute/${name}. Check that it exists and has a running controller.`,
            );
    }
}

/**
 * Deletes removed resources' objects without waiting for them to go. Their PersistentVolumeClaims
 * are kept, like Uncloud volumes; returns their names by resource id.
 */
export async function removeFromKubernetes(
    client: KubernetesClient,
    removed: { namespace: string; resourceId: string }[],
    signal?: AbortSignal,
) {
    const typesByNamespace = new Map<string, ResourceType[]>();
    const claimsByNamespace = new Map<string, Awaited<ReturnType<typeof namespaceClaims>>>();
    const kept = new Map<string, string[]>();

    for (const { namespace, resourceId } of removed) {
        let types = typesByNamespace.get(namespace);

        if (!types) {
            // Never from the cache: nothing looks again for an object of a kind installed since.
            types = await removableTypes({ ...client, cacheKey: undefined }, signal, namespace);
            typesByNamespace.set(namespace, types);
        }

        let claims = claimsByNamespace.get(namespace);

        if (!claims) {
            // Listed first, so a claim is never left without anyone knowing it was this resource's.
            claims = await namespaceClaims(client, namespace, signal);
            claimsByNamespace.set(namespace, claims);
        }

        kept.set(
            resourceId,
            claims.flatMap((claim) => (claim.resourceId === resourceId ? [claim.name] : [])),
        );

        const deletions = (
            await appliedObjects(client, types, namespace, resourceId, signal)
        ).flatMap(({ type, names }) => names.map((name) => ({ type, name })));

        // A zero timeout sends the deletion without waiting for it.
        await runBounded(deletions, K8S_CONCURRENCY, ({ type, name }) =>
            deleteObject(client, type, namespace, name, 0, signal).then(() => {}),
        );
    }

    return kept;
}

/**
 * Deploys a resource's manifests into `namespace`: removes the objects it no longer has, applies
 * the rest with server-side apply, then waits for its workloads to roll out. `references` holds
 * the resolved `{{ id.KEY }}` values its container env reads, keyed by `<resourceId>.<KEY>`.
 * `recreate` restarts every workload's pods even when nothing changed, as Redeploy does on Uncloud.
 * Claims are never pruned, so their data stays: `records.keep` gets the ones the manifests dropped.
 * Returns the claims the manifests define, all labelled as this resource's by then.
 */
export async function deployToKubernetes(
    attempt: DeploymentAttempt,
    client: KubernetesClient,
    namespace: string,
    references: Record<string, string> = {},
    recreate = false,
    records = UNRECORDED,
) {
    const { resourceId, signal, log } = attempt;

    async function fail(reason: string): Promise<never> {
        await log(reason, "error", "attempt-failed");
        throw new DeploymentError(reason);
    }

    attempt.setStep("Checking the manifests.");
    await log("Checking the manifests.");
    const discover = discovery(client, signal);
    let objects: KubernetesObject[];
    let types: ResourceType[];

    try {
        objects = prepareObjects(
            applyReferences(parseManifests(attempt.spec), references, resourceId),
            namespace,
            resourceId,
        );
        types = await resolveTypes(discover, objects);
    } catch (error) {
        if (error instanceof ManifestError) return fail(error.message);

        if (error instanceof KubernetesApiError)
            return fail(`Couldn't discover the cluster's APIs: ${error.message}`);

        throw error;
    }

    if (objects.length === 0) return fail("The manifests define no objects.");

    // Objects of the same name in this namespace belong to one resource at a time.
    attempt.setStep("Waiting for deployments using the same objects.");
    await attempt.acquire(
        objects.map(
            (object, index) =>
                `object:${namespace}/${resourceKey(types[index]!)}/${object.metadata.name}`,
        ),
    );

    attempt.setStep("Creating the project's namespace.");

    try {
        await ensureNamespace(client, namespace, signal);
    } catch (error) {
        if (!(error instanceof KubernetesApiError)) throw error;

        return fail(`Couldn't prepare namespace ${namespace}: ${error.message}`);
    }

    attempt.setStep("Checking who owns the objects.");

    try {
        await runBounded(objects, K8S_CONCURRENCY, (object, index) =>
            assertOwnable(client, types[index]!, object, resourceId, records.existing, signal),
        );
    } catch (error) {
        if (error instanceof ManifestError) return fail(error.message);

        if (error instanceof KubernetesApiError)
            return fail(`Couldn't check object ownership: ${error.message}`);

        throw error;
    }

    await attempt.setProgress(10);

    // Recorded before pruning, so a deploy that fails later still leaves them on the canvas.
    await records.keep(
        (await namespaceClaims(client, namespace, signal)).flatMap((claim) =>
            claim.resourceId === resourceId && !definesClaim(objects, claim.name)
                ? [claim.name]
                : [],
        ),
    );

    // Removed, and waited for, before applying, so a renamed workload never runs beside its
    // replacement on one volume.
    attempt.setStep("Removing objects the manifests no longer have.");

    const keep = new Set(
        objects.map((object, index) => `${resourceKey(types[index]!)}/${object.metadata.name}`),
    );

    const removable = await removableTypes(client, signal, namespace);

    const stale = (await appliedObjects(client, removable, namespace, resourceId, signal)).flatMap(
        ({ type, names }) =>
            names.flatMap((name) =>
                keep.has(`${resourceKey(type)}/${name}`) ? [] : [{ type, name }],
            ),
    );

    await runBounded(stale, K8S_CONCURRENCY, async ({ type, name }) => {
        signal.throwIfAborted();
        await log(`Removing ${type.kind}/${name}: it is no longer in the manifests.`);

        if (!(await deleteObject(client, type, namespace, name, DELETE_TIMEOUT_MS, signal)))
            return fail(
                `${type.kind}/${name} is still shutting down after 5 minutes. Deploy again once it is gone.`,
            );
    });

    attempt.setStep("Applying the manifests.");
    await log(`Applying ${objects.length} object(s) to ${namespace}.`);

    for (const [index, object] of objects.entries()) {
        signal.throwIfAborted();

        try {
            let prepared = object;

            if (object.kind === "StatefulSet")
                prepared = await keepClaimTemplates(client, types[index]!, object, signal);
            else if (object.kind === "Job")
                prepared = await keepJobTemplate(client, types[index]!, object, signal);

            await applyObject(client, types[index]!, prepared, signal);
        } catch (error) {
            if (!(error instanceof KubernetesApiError)) throw error;

            return fail(`Couldn't apply ${objectName(object)}: ${error.message}`);
        }

        await log(`Applied ${objectName(object)}.`);
    }

    await attempt.setProgress(40);

    const workloads = objects.flatMap((object, index) =>
        WORKLOAD_KINDS.has(object.kind) ? [{ object, type: types[index]! }] : [],
    );

    if (recreate) {
        attempt.setStep("Restarting the pods.");

        for (const { object, type } of workloads) {
            try {
                await restartWorkload(client, type, namespace, object.metadata.name, signal);
            } catch (error) {
                if (!(error instanceof KubernetesApiError)) throw error;

                return fail(`Couldn't restart ${objectName(object)}: ${error.message}`);
            }

            await log(`Restarting ${objectName(object)}.`);
        }
    }

    if (workloads.length > 0) {
        attempt.setStep(
            workloads.length === 1
                ? `Waiting for ${objectName(workloads[0]!.object)} to roll out.`
                : `Waiting for ${workloads.length} workloads to roll out.`,
        );

        const rolloutController = new AbortController();
        const rolloutSignal = AbortSignal.any([signal, rolloutController.signal]);
        let ready = 0;
        let firstFailure: DeploymentError | undefined;

        const results = await Promise.allSettled(
            workloads.map(async ({ object, type }) => {
                await log(`Waiting for ${objectName(object)} to roll out.`);

                let outcome: Awaited<ReturnType<typeof waitForRollout>>;

                try {
                    outcome = await waitForRollout(
                        client,
                        type,
                        namespace,
                        object.metadata.name,
                        ROLLOUT_TIMEOUT_MS,
                        rolloutSignal,
                    );
                } catch (error) {
                    // Only ignore aborts triggered by another workload's failure.
                    if (rolloutController.signal.aborted && !signal.aborted) return;

                    rolloutController.abort();
                    throw error;
                }

                if (outcome.state === "failed") {
                    const isFirst = !firstFailure;
                    const baseMessage = `${objectName(object)} didn't roll out${outcome.reason ? `: ${outcome.reason}` : "."}`;

                    if (isFirst) firstFailure = new DeploymentError(baseMessage);

                    rolloutController.abort();

                    let message = baseMessage;

                    try {
                        const problems = [
                            ...(outcome.reason ? [outcome.reason] : []),
                            ...podProblems(
                                await resourcePods(client, namespace, [resourceId], signal),
                            ),
                        ];

                        if (problems.length)
                            message = `${objectName(object)} didn't roll out: ${problems.join("; ")}`;
                    } catch {
                        // Best-effort diagnostics: keep baseMessage if pod lookup fails.
                    }

                    if (isFirst) {
                        firstFailure = new DeploymentError(message);
                        await log(message, "error", "attempt-failed").catch(() => {});
                    }

                    return;
                }

                ready++;
                await log(`${objectName(object)} is ready.`);
                await attempt.setProgress(40 + Math.round((55 * ready) / workloads.length));
            }),
        );

        if (firstFailure) throw firstFailure;

        for (const result of results) {
            if (result.status === "rejected") throw result.reason;
        }
    }

    if (objects.some((object) => object.kind === "HTTPRoute")) {
        attempt.setStep("Checking the HTTPRoutes.");

        // The routes are applied; not being able to read their status is no reason to fail.
        // A dropped connection too: the workloads are ready, only a cancel stops the deploy here.
        await checkRoutes(client, namespace, resourceId, log, signal).catch(
            async (error: Error) => {
                if (signal.aborted) throw error;

                await log(`Warning: couldn't read the HTTPRoutes' status: ${error.message}`);
            },
        );
    }

    const claims = (await namespaceClaims(client, namespace, signal)).filter((claim) =>
        definesClaim(objects, claim.name),
    );

    const others = [
        ...new Set(
            claims.flatMap((claim) =>
                claim.resourceId && claim.resourceId !== resourceId ? [claim.resourceId] : [],
            ),
        ),
    ];

    const existing = others.length ? await records.existing(others) : new Set<string>();
    const defined: string[] = [];

    // A claim the manifests define but that isn't labelled as this resource's was made from a
    // template an earlier build applied unlabelled, or was left by a deleted resource and is used
    // again. One labelled with a resource that still exists stays that resource's data.
    for (const claim of claims) {
        if (claim.resourceId !== resourceId) {
            if (claim.resourceId && existing.has(claim.resourceId)) continue;

            await labelClaim(client, namespace, claim.name, resourceId, signal);
            await log(`PersistentVolumeClaim/${claim.name} is now this resource's.`);
        }

        defined.push(claim.name);
    }

    return defined;
}
