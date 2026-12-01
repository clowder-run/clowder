import { DeploymentError, type DeploymentAttempt } from "@clowder/db/deployments";
import {
    applyObject,
    assertOwnable,
    deleteObject,
    discovery,
    ensureNamespace,
    labelledNames,
    resolveTypes,
    resourceKey,
    type ResourceType,
} from "./apply";
import { KubernetesApiError, type KubernetesClient } from "./client";
import {
    ManifestError,
    objectName,
    parseManifests,
    prepareObjects,
    type KubernetesObject,
} from "./manifests";
import { podProblems, resourcePods } from "./pods";
import { waitForRollout, WORKLOAD_KINDS } from "./rollout";

// StatefulSets and DaemonSets have no deadline of their own; Deployments usually fail sooner.
const ROLLOUT_TIMEOUT_MS = 10 * 60_000;

// Pods get 30s to stop by default; this leaves room for longer grace periods.
const DELETE_TIMEOUT_MS = 5 * 60_000;

// Pruning one would delete its volume's data, like removing an Uncloud volume.
const KEPT_KINDS = new Set(["PersistentVolumeClaim"]);

/**
 * Deploys a resource's manifests into `namespace`: removes the objects it no longer has, applies
 * the rest with server-side apply, then waits for its workloads to roll out.
 * `previousSpec` is the last deployed manifests, so kinds the new ones dropped are pruned too.
 */
export async function deployToKubernetes(
    attempt: DeploymentAttempt,
    client: KubernetesClient,
    namespace: string,
    previousSpec: string | null,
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
        objects = prepareObjects(parseManifests(attempt.spec), namespace, resourceId);
        types = await resolveTypes(discover, objects);
    } catch (error) {
        if (!(error instanceof ManifestError)) throw error;

        return fail(error.message);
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
    await ensureNamespace(client, namespace, signal);

    attempt.setStep("Checking who owns the objects.");

    try {
        for (const [index, object] of objects.entries())
            await assertOwnable(client, types[index]!, object, resourceId, signal);
    } catch (error) {
        if (!(error instanceof ManifestError)) throw error;

        return fail(error.message);
    }

    await attempt.setProgress(10);

    // Removed, and waited for, before applying, so a renamed workload never runs beside its
    // replacement on one volume.
    attempt.setStep("Removing objects the manifests no longer have.");

    const keep = new Set(
        objects.map((object, index) => `${resourceKey(types[index]!)}/${object.metadata.name}`),
    );

    const previous = previousSpec ? safeParseManifests(previousSpec) : [];
    const candidates = new Map<string, ResourceType>();

    for (const object of [...previous, ...objects]) {
        const type = await discover(object.apiVersion, object.kind);

        if (type?.namespaced && !KEPT_KINDS.has(type.kind)) candidates.set(resourceKey(type), type);
    }

    for (const type of candidates.values())
        for (const name of await labelledNames(client, type, namespace, resourceId, signal)) {
            if (keep.has(`${resourceKey(type)}/${name}`)) continue;

            signal.throwIfAborted();
            await log(`Removing ${type.kind}/${name}: it is no longer in the manifests.`);

            if (!(await deleteObject(client, type, namespace, name, DELETE_TIMEOUT_MS, signal)))
                return fail(
                    `${type.kind}/${name} is still shutting down after 5 minutes. Deploy again once it is gone.`,
                );
        }

    attempt.setStep("Applying the manifests.");
    await log(`Applying ${objects.length} object(s) to ${namespace}.`);

    for (const [index, object] of objects.entries()) {
        signal.throwIfAborted();

        try {
            await applyObject(client, types[index]!, object, signal);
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

    for (const [index, { object, type }] of workloads.entries()) {
        attempt.setStep(`Waiting for ${objectName(object)} to roll out.`);
        await log(`Waiting for ${objectName(object)} to roll out.`);

        const state = await waitForRollout(
            client,
            type,
            namespace,
            object.metadata.name,
            ROLLOUT_TIMEOUT_MS,
            signal,
        );

        if (state === "failed") {
            const problems = podProblems(await resourcePods(client, namespace, resourceId, signal));

            return fail(
                `${objectName(object)} didn't roll out${problems.length ? `: ${problems.join("; ")}` : "."}`,
            );
        }

        await log(`${objectName(object)} is ready.`);
        await attempt.setProgress(40 + Math.round((55 * (index + 1)) / workloads.length));
    }
}

// The previous manifests deployed once, so they parse; if not, prune only what the new ones name.
function safeParseManifests(spec: string) {
    try {
        return parseManifests(spec);
    } catch {
        return [];
    }
}
