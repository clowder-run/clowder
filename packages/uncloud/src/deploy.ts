import type { Database } from "@clowder/db";
import {
    createDeploymentLogBatcher,
    DeploymentError,
    type DeploymentAttempt,
} from "@clowder/db/deployments";
import { organizationLogins, readableLogins } from "@clowder/db/registry-logins";
import type { resourceDeploymentInputs } from "@clowder/db/schema/index";
import { parseEnv } from "@clowder/config/env-lines";
import { registryLabel } from "@clowder/config/image-reference";
import YAML from "yaml";
import {
    assertServiceNames,
    ComposeVariableError,
    composeImages,
    formatComposeFile,
    inlineComposeConfigs,
    interpolateCompose,
    prefixName,
    type ResourceIdentity,
    type VariableReferences,
} from "./compose";
import { buildImages, pruneBuiltImages, type CheckoutSource } from "./build";
import { withPulledImages } from "./compose-images";
import { composeDatabaseService } from "./database-engines";
import { deployCompose, environmentCredentials } from "./deploy-compose";
import { hasSidecar, ucClient, unwrap } from "./index";
import { parseIngressCompose } from "./ingress";
import { dockerConfig, imageRegistries, loginCredentials } from "./registry-logins";
import { bounded } from "./initialize-cluster";
import {
    attemptedServices,
    clusterReservedServices,
    deployedServiceNames,
    staleServices,
} from "./stale-services";

/** `{{ id.KEY }}` references: the deploy job resolves them once Uncloud supplies the cluster domain. */
export type UncloudReferences = {
    /** Text that may use CLOWDER_DOMAIN: the Compose, its Variables and every referenced resource. */
    sources: string[];
    resolve: (domain: string | undefined) => VariableReferences;
};

// The sidecar takes 64 KiB of headers, and these are sent as base64.
const MAX_LOGINS_LENGTH = 45_000;

// How long Uncloud gets to deploy; the job's own limit leaves room for building images first.
const DEPLOY_TIMEOUT = 15 * 60_000;

// A built-in variable from before the rename, used unescaped (`$$` is a literal `$`).
const LEGACY_VARIABLE =
    /(?<!\$)(?:\$\$)*\$\{?STOAT_(?:DOMAIN|PREFIX|PROJECT_ID|PROJECT_NAME|RESOURCE_ID|RESOURCE_NAME)(?![A-Za-z0-9_])/u;

/** Whether Compose uses a built-in variable or the extension key from before the rename. */
export function usesLegacyNames(compose: string) {
    let found = false;

    // Parsed, so comments that mention the old names don't count.
    YAML.visit(YAML.parseDocument(compose), {
        Pair: (_, pair) => {
            if (YAML.isScalar(pair.key) && pair.key.value === "x-stoat") found = true;
        },
        Scalar: (_, scalar) => {
            if (LEGACY_VARIABLE.test(String(scalar.value))) found = true;
        },
    });

    return found;
}

/**
 * The volumes a formatted Compose file may create, by their names on the cluster. Two deploys of
 * one at once could each create it, on different machines. External ones already exist.
 */
function createdVolumes(compose: string) {
    const volumes = YAML.parseDocument(compose, { merge: true }).get("volumes", true);

    if (!YAML.isMap(volumes)) return [];

    return volumes.items.flatMap(({ key, value }) =>
        YAML.isMap(value) && value.get("external")
            ? []
            : [String((YAML.isMap(value) && value.get("name")) || key)],
    );
}

/**
 * Deploys a resource's Compose to its Uncloud cluster: builds its images, removes the services it
 * no longer has, then deploys the rest through the sidecar. Returns the database engine the Compose declares.
 */
export async function deployToUncloud(
    db: Database,
    attempt: DeploymentAttempt,
    input: typeof resourceDeploymentInputs.$inferSelect & { env: string },
    identity: ResourceIdentity | undefined,
    references: UncloudReferences,
    checkout: CheckoutSource,
) {
    const { clusterId, resourceId, spec: deployedSpec, signal, log } = attempt;

    const cluster = await db.query.clusters.findFirst({
        columns: {
            organizationId: true,
            sidecarUrl: true,
            sidecarToken: true,
            sidecarCertificate: true,
        },
        where: { id: clusterId },
    });

    if (!cluster) throw new Error("The cluster no longer exists.");

    if (!hasSidecar(cluster)) throw new Error("Only Uncloud clusters run this.");

    const uc = ucClient(cluster.sidecarUrl, {
        token: cluster.sidecarToken,
        certificate: cluster.sidecarCertificate,
    });

    // Stored Compose was migrated, but Compose from Git still says what the repository says,
    // and the legacy domain variable would otherwise resolve to an empty hostname without an error.
    if (usesLegacyNames(deployedSpec)) {
        const message =
            "Rename STOAT_* variables to CLOWDER_* and x-stoat to x-clowder in the Compose file.";

        await log(message, "error", "attempt-failed");
        throw new DeploymentError(message);
    }

    let domain: string | undefined;

    attempt.setStep("Loading the cluster domain.");

    // Every service gets CLOWDER_DOMAIN, so a failed lookup fails the deploy rather than drop it
    // (and restart the containers). Only a cluster without a domain (404) leaves it out, unless
    // text that uses it, including referenced resources, needs it.
    const domainResult = await uc.GET("/api/v1/cluster/domain", {
        signal: bounded(signal, 15_000),
    });

    if (
        domainResult.response.status !== 404 ||
        /CLOWDER_DOMAIN/u.test(references.sources.join("\n"))
    )
        domain = (await unwrap(domainResult)).domain || undefined;

    attempt.setStep("Formatting Compose snapshot.");
    await log("Formatting Compose snapshot.");
    let spec: string;
    let resolved: VariableReferences;
    const reserved = await clusterReservedServices(db, clusterId, resourceId);

    try {
        assertServiceNames(deployedSpec, input.prefix ?? undefined, reserved);
        resolved = references.resolve(domain);
        spec = interpolateCompose(
            deployedSpec,
            input.env,
            input.prefix ?? undefined,
            domain,
            resolved,
            identity,
        );
    } catch (error) {
        if (!(error instanceof ComposeVariableError)) throw error;
        await log(error.message, "error", "attempt-failed");
        throw new DeploymentError(error.message);
    }

    const savedLogins = await organizationLogins(db, cluster.organizationId);
    const logins = readableLogins(savedLogins);

    // `.env` and referenced values may not appear in the Compose environment,
    // e.g. `image: app:${TAG}`, so they get the same key-based masking here.
    const credentials = [
        cluster.sidecarToken,
        ...Object.entries(parseEnv(input.env)).flatMap(([key, value = ""]) =>
            environmentCredentials(key, value),
        ),
        // Reference keys are `<resourceId>.<KEY>`.
        ...Object.entries(resolved).flatMap(([reference, value]) =>
            environmentCredentials(reference.slice(reference.lastIndexOf(".") + 1), value),
        ),
        ...loginCredentials(logins),
    ];

    for (const { registry, password } of savedLogins)
        if (password === null)
            await log(
                `The saved login for ${registryLabel(registry)} can't be decrypted. Save it again in the organization's settings.`,
                "error",
            );

    try {
        spec = await buildImages(db, attempt, cluster, uc, spec, credentials, checkout, logins);
    } catch (error) {
        if (!(error instanceof DeploymentError || error instanceof ComposeVariableError))
            throw error;
        await log(error.message, "error", "attempt-failed");
        throw new DeploymentError(error.message);
    }

    const images = composeImages(spec);
    const registries = imageRegistries(Object.values(images));

    // Only what this deploy needs: the sidecar has no use for the others.
    let usedLogins = logins.filter(({ registry }) => registries.has(registry));

    if (dockerConfig(usedLogins).length > MAX_LOGINS_LENGTH) {
        const reason = "The registry logins this deployment needs are too long together.";

        await log(reason, "error", "attempt-failed");
        throw new DeploymentError(reason);
    }

    if (usedLogins.length > 0) {
        const { data } = await uc
            .GET("/healthz", { signal: bounded(signal, 15_000) })
            .catch(() => ({ data: undefined }));

        if (!data?.registryLogins) {
            usedLogins = [];
            await log(
                `${data ? "This cluster's sidecar is too old to use registry logins" : "The sidecar didn't say whether it can use registry logins"}, so private images only pull on machines that ran docker login. ${data ? "Update the sidecar." : "Check that /healthz answers."}`,
                "error",
            );
        }
    }

    const urls = parseIngressCompose(spec).entries.flatMap((entry) => {
        if (entry.kind !== "http") return [];

        // Uncloud serves a port without a hostname at `<service>.<cluster domain>`.
        const host =
            entry.hostname ??
            (domain && `${prefixName(entry.service, input.prefix ?? undefined)}.${domain}`);

        return host ? [`${entry.protocol}://${host}`] : [];
    });

    // History shows what shipped; Variables and referenced resources may change later.
    const { rows } = await db.$client.query<{ pull: string[] | null }>(
        `UPDATE deployments SET metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb
         WHERE id = $1 RETURNING metadata->'pull' AS pull`,
        [attempt.deploymentId, JSON.stringify({ images, urls })],
    );

    const pull = rows[0]?.pull ?? [];

    // Only in what ships now: the saved Compose file keeps its own policy.
    if (pull.length > 0) spec = withPulledImages(spec, pull);

    const compose = formatComposeFile(
        inlineComposeConfigs(spec, input.configFiles),
        input.prefix ?? undefined,
    );

    if (compose.serviceCount === 0) {
        const reason = "Compose file defines no services.";

        await log(reason, "error", "attempt-failed");
        throw new DeploymentError(reason);
    }

    let engine: string | undefined;

    try {
        engine = composeDatabaseService(deployedSpec)?.engine;
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);

        await log(reason, "error", "attempt-failed");
        throw new DeploymentError(reason);
    }

    await log(`Formatted ${compose.serviceCount} service(s).`);

    // Renamed, deleted or moved services would otherwise keep running beside their replacement,
    // possibly on the same volume, so they go before the new Compose starts. Volumes stay.
    attempt.setStep("Removing services the Compose file no longer has.");

    // This resource's own names can't change meanwhile: it holds its resource lock.
    const { own } = await deployedServiceNames(db, clusterId, resourceId);

    // Services left by a failed deploy are in no snapshot. They still carry this resource's prefix,
    // or were started by that attempt.
    const running = await unwrap(
        uc.GET("/api/v1/services", { signal: bounded(signal, 30_000) }),
    ).then(
        ({ items }) => items,
        () => [],
    );

    const leftovers = input.prefix
        ? running.map(({ name }) => name).filter((name) => name.startsWith(`${input.prefix}-`))
        : await attemptedServices(db, resourceId, running);

    // Every service this deploy creates or may remove. Deploys sharing none run in parallel;
    // one that shares a name (a service moved between resources) waits, so stale removal
    // below always sees the other deploy's finished snapshot. So does one that shares a volume,
    // like an app and its worker. One call takes them all, in one order, so none deadlock.
    attempt.setStep("Waiting for deployments using the same services or volumes.");
    await attempt.acquire([
        ...[...compose.serviceNames, ...own, ...leftovers].map((name) => `service:${name}`),
        ...createdVolumes(compose.yaml).map((name) => `volume:${name}`),
    ]);

    // Read after locking: a deploy we waited for may have just taken one of these services.
    const { others } = await deployedServiceNames(db, clusterId, resourceId);

    for (const name of staleServices([...own, ...leftovers], compose.serviceNames, [
        ...others,
        ...reserved,
    ])) {
        signal.throwIfAborted();
        await log(`Removing ${name}: it is no longer in the Compose file. Its volumes are kept.`);

        const result = await uc
            .DELETE("/api/v1/services/{id}", {
                params: { path: { id: name } },
                signal: bounded(signal, 60_000),
            })
            .catch(() => null);

        // Already gone is what we wanted. Anything else stops the deploy: the old service may
        // still run on the volume its replacement would start on.
        if (!result || (!result.response.ok && result.response.status !== 404)) {
            const reason = `Could not remove ${name}: ${result?.error?.error ?? "the sidecar did not respond"}. Remove it from the cluster by hand, then deploy again.`;

            await log(reason, "error", "attempt-failed");
            throw new DeploymentError(reason);
        }
    }

    attempt.setStep("Deploying Compose to the cluster.");
    await log("Deploying Compose to the cluster.");
    await attempt.setProgress(5);

    const deployLogs = createDeploymentLogBatcher(db, attempt.deploymentId);

    try {
        await deployCompose(
            uc,
            compose.yaml,
            bounded(signal, DEPLOY_TIMEOUT),
            async (text, level, event) => {
                deployLogs.push(text, level, event);
            },
            undefined,
            credentials,
            attempt.setProgress,
            input.recreate,
            usedLogins,
        );
    } finally {
        await deployLogs.flush();
    }

    // The new images run either way, so a machine that can't clean up doesn't fail the deploy.
    await pruneBuiltImages(db, attempt, uc, images).catch(() =>
        log("Could not remove older built images from the machines."),
    );

    return { engine };
}
