import type { Database } from "@clowder/db";
import { resourceBuilder } from "@clowder/db/builders";
import {
    createDeploymentLogBatcher,
    DeploymentError,
    type DeploymentAttempt,
    KEPT_DEPLOYMENTS,
} from "@clowder/db/deployments";
import type { DeploymentMetadata } from "@clowder/db/schema/index";
import { mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, posix, sep } from "node:path";
import * as v from "valibot";
import YAML from "yaml";
import {
    buildSpec,
    builtImage,
    composeBuilds,
    IMAGE_REGISTRY,
    repositoryPath,
    resourceImages,
    withBuiltImages,
    type ImageBuild,
} from "./build-spec";
import {
    dockerfileOptions,
    pushOutput,
    railpackOptions,
    runBuild,
    secretEnv,
    serveBuildkit,
} from "./buildctl";
import { BUILDER_SERVICE, builderSettings } from "./builder";
import {
    ComposeVariableError,
    interpolateCompose,
    prefixName,
    resourceComposePrefix,
    resourceEnv,
} from "./compose";
import { environmentCredentials, redactor } from "./deploy-compose";
import { isObject, isString } from "./guards";
import { serveUncloudSocket, UcApiError, unwrap, type Machine, type UcClient } from "./index";
import { bounded } from "./initialize-cluster";
import { prepareRailpack } from "./railpack";
import { dockerConfig, type DockerLogin } from "./registry-logins";
import { connectUc, createWorkspace } from "./ssh-setup";

/** Where a deployment that builds checks out its commit, saved when it was queued. */
export type GitCheckout = NonNullable<DeploymentMetadata["git"]>;

/**
 * Writes the files of a resource's Git commit to an empty directory. It lives in `@clowder/api`,
 * which has the Git credentials, so the worker passes it in.
 */
export type CheckoutSource = (
    db: Database,
    resourceId: string,
    source: GitCheckout,
    commit: string,
    directory: string,
    signal: AbortSignal,
) => Promise<void>;

// Uncloud's image registry on each machine's private address.
const REGISTRY_PORT = 51500;

const containerInspect = v.object({
    Id: v.string(),
    State: v.nullish(v.object({ Running: v.optional(v.boolean()) })),
    HostConfig: v.nullish(v.object({ Runtime: v.optional(v.string()) })),
});

const imageSummary = v.object({ RepoTags: v.nullish(v.array(v.string())) });

/** Where Uncloud's registry listens on a machine: the first address of its subnet. */
export function registryAddress(subnet: string) {
    return `${subnet.split("/")[0]!.replace(/\d+$/u, (host) => String(Number(host) + 1))}:${REGISTRY_PORT}`;
}

/** The machines a service may run on: those its `x-machines` names, or all of them. */
export function serviceMachines<T extends { id: string; name: string }>(
    compose: string,
    service: string,
    machines: T[],
) {
    const config: unknown = YAML.parse(compose, { merge: true, maxAliasCount: 100 });
    const services = isObject(config) ? config.services : undefined;
    const definition = isObject(services) ? services[service] : undefined;
    const placement = isObject(definition) ? definition["x-machines"] : undefined;

    // A list, or names separated by commas.
    const names = (isString(placement) ? placement.split(",") : [placement ?? []].flat()).map(
        (name) => String(name).trim(),
    );

    return names.length
        ? machines.filter(({ id, name }) => names.includes(id) || names.includes(name))
        : machines;
}

/** The runtime the builder's deployed Compose file asks for. */
function deployedRuntime(builder: NonNullable<Awaited<ReturnType<typeof resourceBuilder>>>) {
    const { runtime } = builderSettings(builder.spec, builder);

    if (!builder.spec || !runtime?.includes("$")) return runtime;

    return builderSettings(interpolateCompose(builder.spec, resourceEnv(builder)), builder).runtime;
}

/** The builder's running container, checked to have the runtime its settings ask for. */
async function builderContainer(
    uc: UcClient,
    service: string,
    builder: { name: string; runtime: string | null },
    signal: AbortSignal,
) {
    const found = await unwrap(
        uc.GET("/api/v1/services/{id}", {
            params: { path: { id: service } },
            signal: bounded(signal, 30_000),
        }),
    ).catch((error) => {
        if (error instanceof UcApiError && error.status === 404) return null;

        throw error;
    });

    const container = found?.containers
        .map((item) => ({
            ...v.parse(containerInspect, item.container),
            machineId: item.machineId,
        }))
        .find(({ State }) => State?.Running);

    if (!container)
        throw new DeploymentError(
            `The builder ${builder.name} isn't running. Check its deployment on the cluster page, then deploy again.`,
        );

    // Older Uncloud drops `runtime` without an error, and a build must not run less isolated than asked.
    if (builder.runtime && container.HostConfig?.Runtime !== builder.runtime)
        throw new DeploymentError(
            `The builder ${builder.name} runs with ${container.HostConfig?.Runtime ?? "Docker's default runtime"} instead of ${builder.runtime}. Runtimes need Uncloud newer than 0.22.`,
        );

    return container;
}

/** Refuses machines the builder couldn't push to, which BuildKit would only report by hanging. */
async function checkRegistries(
    uc: UcClient,
    service: string,
    container: { Id: string; machineId: string },
    builder: Machine | undefined,
    machines: Machine[],
    signal: AbortSignal,
) {
    const groups = await unwrap(
        uc.GET("/api/v1/images", {
            params: { query: { name: `${IMAGE_REGISTRY}/*` } },
            signal: bounded(signal, 60_000),
        }),
    );

    await Promise.all(
        machines.map(async ({ id, name, arch, network }) => {
            const group = groups.items.find(({ metadata }) => metadata?.machineId === id);

            if (group && !group.containerdStore)
                throw new DeploymentError(
                    `${name} doesn't use Docker's containerd image store, which built images need. Turn it on in the machine's Docker settings, then deploy again.`,
                );

            // shortcut: images are built for the builder's CPU only, add a platform option for mixed clusters.
            if (builder?.arch && arch && arch !== builder.arch)
                throw new DeploymentError(
                    `The builder makes ${builder.arch} images, but ${name} is ${arch}. Set x-machines on the service to machines like the builder's, or pick another builder.`,
                );

            if (!network?.subnet) throw new Error(`${name} has no network.`);

            const [host = "", port = ""] = registryAddress(network.subnet).split(":");

            const { exitCode } = await unwrap(
                uc.POST("/api/v1/services/{id}/containers/{container}/exec", {
                    params: { path: { id: service, container: container.Id } },
                    body: { command: ["nc", "-z", "-w", "5", host, port] },
                    signal: bounded(signal, 30_000),
                }),
            );

            if (exitCode !== 0)
                throw new DeploymentError(
                    `The builder can't reach the image registry on ${name}. Allow TCP port ${port} on ${host} from the cluster's containers in that machine's firewall, then deploy again.`,
                );
        }),
    );
}

/** `path` inside the checkout, refusing symlinks that lead out of it. */
export async function checkoutPath(root: string, build: ImageBuild, path: string) {
    const resolved = await realpath(join(root, path)).catch(() => null);

    if (!resolved)
        throw new ComposeVariableError(
            `Service ${build.service} builds from ${path}, which isn't in the repository.`,
        );

    if (resolved !== root && !resolved.startsWith(`${root}${sep}`))
        throw new ComposeVariableError(
            `Service ${build.service} builds from ${path}, which is outside the repository.`,
        );

    return resolved;
}

/**
 * Builds the images of services with `build` on the resource's builder, and returns the Compose
 * file that runs them. `spec` is the interpolated Compose file, and comes back unchanged when it
 * builds nothing.
 *
 * TODO: build images for Kubernetes clusters, which have no builders yet.
 */
export async function buildImages(
    db: Database,
    attempt: DeploymentAttempt,
    cluster: { sidecarUrl: string; sidecarToken: string; sidecarCertificate: string | null },
    uc: UcClient,
    spec: string,
    credentials: string[],
    checkout: CheckoutSource,
    logins: DockerLogin[],
) {
    const builds = composeBuilds(spec);

    if (builds.length === 0) return spec;

    const { resourceId, signal, setStep } = attempt;

    const redact = redactor([
        ...credentials,
        ...builds.flatMap(({ args }) =>
            Object.entries(args).flatMap(([key, value]) => environmentCredentials(key, value)),
        ),
    ]);

    const logs = createDeploymentLogBatcher(db, attempt.deploymentId);

    // Lines are batched in order without holding up the build.
    const log = (text: string, event = "step") => {
        logs.push(redact(text), "info", event);
    };

    setStep("Preparing the builder.");

    const [picked, resource, deployment] = await Promise.all([
        resourceBuilder(db, attempt.clusterId, resourceId),
        db.query.resources.findFirst({
            columns: { slug: true },
            where: { id: resourceId },
        }),
        db.query.deployments.findFirst({
            columns: { metadata: true },
            where: { id: attempt.deploymentId },
        }),
    ]);

    const git = deployment?.metadata?.git;

    if (!resource || !git)
        throw new DeploymentError("Connect this resource to a Git repository to build its images.");

    // Sources synced before commit messages were recorded have no commit on the deployment.
    const commit = deployment.metadata?.commit?.sha ?? git.revision;

    if (!picked) throw new DeploymentError("Add a builder on the cluster page to build images.");

    // Its deploy lock, shared until this attempt ends: builds on one builder run side by side,
    // while its own redeploys wait for them and removing it is refused.
    setStep(`Waiting for ${picked.name} to finish deploying.`);
    await attempt.acquire([`resource:${picked.id}`], true);

    // Read again, with the settings it now runs with; it may have been removed while we waited.
    const builder = await resourceBuilder(db, attempt.clusterId, resourceId);

    if (builder?.id !== picked.id)
        throw new DeploymentError(
            `The builder ${picked.name} was removed while this deployment waited for it. Deploy again.`,
        );

    const service = prefixName(BUILDER_SERVICE, resourceComposePrefix(builder));
    const composeDirectory = posix.dirname(git.path);
    const workspace = await createWorkspace("clowder-build-");
    let checkoutDone: Promise<void> = Promise.resolve();

    try {
        // BuildKit and uc report real paths, and macOS's temp directory is a symlink.
        const source = join(await realpath(workspace.dir), "source");
        await mkdir(source);

        // Start checking out the commit while validating machines, builder, and registries.
        log(`Checking out ${commit.slice(0, 12)}.`);
        checkoutDone = checkout(db, resourceId, git, commit, source, signal);
        checkoutDone.catch(() => {});

        const { items } = await unwrap(
            uc.GET("/api/v1/machines", { signal: bounded(signal, 30_000) }),
        );

        const up = items.filter(({ state, network }) => state === "Up" && network?.subnet);

        const plans = builds.map((build) => {
            const machines = serviceMachines(spec, build.service, up);

            if (machines.length === 0)
                throw new DeploymentError(
                    `No machine that service ${build.service} can run on is up.`,
                );

            const context = repositoryPath(build.service, composeDirectory, build.context);

            return {
                build,
                machines,
                context,
                dockerfile: repositoryPath(
                    build.service,
                    context,
                    build.dockerfile ?? "Dockerfile",
                ),
                image: builtImage(resource.slug, commit, build),
            };
        });

        const container = await builderContainer(
            uc,
            service,
            { name: builder.name, runtime: deployedRuntime(builder) },
            signal,
        );

        const used = new Set(plans.flatMap(({ machines }) => machines));
        const builderMachine = items.find(({ id }) => id === container.machineId);
        await checkRegistries(uc, service, container, builderMachine, [...used], signal);

        const images = Object.fromEntries(plans.map(({ build, image }) => [build.service, image]));

        // Saved before building, so a failed build shows what it tried.
        await db.$client.query("UPDATE deployments SET build_spec = $2 WHERE id = $1", [
            attempt.deploymentId,
            buildSpec(attempt.spec, images, commit, {
                name: builder.name,
                compose: builder.spec ?? "",
            }),
        ]);

        setStep("Checking out the commit.");
        await checkoutDone;
        signal.throwIfAborted();

        setStep("Connecting to the builder.");
        const socketPath = join(workspace.dir, "uncloud.sock");

        const relay = await serveUncloudSocket(cluster.sidecarUrl, socketPath, {
            token: cluster.sidecarToken,
            certificate: cluster.sidecarCertificate,
        });

        try {
            await connectUc(workspace, socketPath);

            // The workspace is buildctl's HOME, and it passes these to BuildKit for base images.
            if (logins.length) {
                const directory = join(workspace.dir, ".docker");
                await mkdir(directory, { mode: 0o700 });
                await writeFile(join(directory, "config.json"), dockerConfig(logins), {
                    mode: 0o600,
                });
            }

            const buildkit = await serveBuildkit(workspace, service);

            try {
                // shortcut: one image at a time, build them in parallel once logs can be told apart.
                for (const { build, machines, context, dockerfile, image } of plans) {
                    setStep(`Building ${build.service}.`);

                    const contextPath = await checkoutPath(source, build, context);

                    // Without a dockerfile setting, a missing Dockerfile means Railpack.
                    const railpack =
                        build.railpack ||
                        (!build.dockerfile &&
                            !(await stat(join(source, dockerfile)).then(
                                (found) => found.isFile(),
                                () => false,
                            )));

                    // Tagged, so the timeline can fold BuildKit's output into its steps.
                    const buildLog = (line: string) => log(line, "build");

                    let options: string[];

                    // Railpack makes every variable it plans with a secret its build reads, commands too.
                    const secrets = railpack ? { ...build.args, ...build.railpackEnv } : {};

                    if (railpack) {
                        log(`Building ${build.service} with Railpack on ${builder.name}.`);

                        const plan = await prepareRailpack(
                            workspace,
                            buildkit.address,
                            contextPath,
                            join(workspace.dir, "railpack", build.service),
                            secrets,
                            buildLog,
                            signal,
                        );

                        options = railpackOptions(contextPath, plan, resourceId, secrets);
                    } else {
                        log(`Building ${build.service} on ${builder.name}.`);

                        const file = await checkoutPath(source, build, dockerfile);

                        if (!(await stat(file)).isFile())
                            throw new ComposeVariableError(
                                `Service ${build.service} has no Dockerfile at ${dockerfile}.`,
                            );

                        options = dockerfileOptions(
                            contextPath,
                            // Not the resolved file's own: a Dockerfile may be a symlink with another name.
                            await checkoutPath(source, build, posix.dirname(dockerfile)),
                            posix.basename(dockerfile),
                            build.target,
                            build.args,
                        );
                    }

                    const destinations = machines.map(
                        ({ network }) => `${registryAddress(network?.subnet ?? "")}/${image}`,
                    );

                    await runBuild(
                        workspace,
                        buildkit.address,
                        [...options, pushOutput(destinations)],
                        // Never baked into the image.
                        secretEnv(secrets),
                        buildLog,
                        signal,
                    );
                    log(`Built ${build.service} as ${image}.`);
                }
            } finally {
                await buildkit.close();
            }
        } catch (error) {
            if (signal.aborted || !(error instanceof Error)) throw error;

            // A failed relay is why uc, and so BuildKit, couldn't be reached.
            throw new DeploymentError(
                redact(
                    relay.error
                        ? `Clowder couldn't reach the builder through the sidecar: ${relay.error.message}`
                        : error.message,
                ),
            );
        } finally {
            await relay.close();
        }

        return withBuiltImages(spec, images);
    } finally {
        await checkoutDone.catch(() => {});
        await logs.flush();
        await rm(workspace.dir, { recursive: true, force: true });
    }
}

/**
 * Removes a resource's built images from the machines, except `keep`. Throws when Docker refuses
 * one, say a container still uses it; callers ignore that, as leftovers only take up disk space.
 */
export async function removeBuiltImages(
    uc: UcClient,
    slug: string,
    keep: ReadonlySet<string>,
    signal: AbortSignal,
) {
    const { items } = await unwrap(
        uc.GET("/api/v1/images", {
            params: { query: { name: `${resourceImages(slug)}/*` } },
            signal,
        }),
    );

    await Promise.all(
        items.map(async ({ images, metadata }) => {
            const stale = images
                .flatMap((image) => v.parse(imageSummary, image).RepoTags ?? [])
                .filter((tag) => tag.startsWith(`${resourceImages(slug)}/`) && !keep.has(tag));

            if (!stale.length || !metadata?.machineId) return;

            const { exitCode, stderr } = await unwrap(
                uc.POST("/api/v1/machines/{id}/exec", {
                    params: { path: { id: metadata.machineId } },
                    body: { command: ["docker", "image", "rm", ...stale] },
                    signal,
                }),
            );

            if (exitCode !== 0)
                throw new Error(`docker image rm exited with ${exitCode}: ${stderr.trim()}`);
        }),
    );
}

/** After a deploy, removes the images that neither it nor the deployments just before it use. */
export async function pruneBuiltImages(
    db: Database,
    attempt: DeploymentAttempt,
    uc: UcClient,
    images: Record<string, string>,
) {
    const current = Object.values(images);

    if (!current.some((image) => image.startsWith(`${IMAGE_REGISTRY}/`))) return;

    const { rows } = await db.$client.query<{
        slug: string;
        images: Record<string, string> | null;
    }>(
        `SELECT r.slug, d.metadata->'images' AS images
         FROM resources r
         LEFT JOIN deployments d ON d.resource_id = r.id AND d.status = 'ready' AND d.build_spec IS NOT NULL
         WHERE r.id = $1
         ORDER BY d.created_at DESC NULLS LAST LIMIT $2`,
        [attempt.resourceId, KEPT_DEPLOYMENTS - 1],
    );

    if (!rows[0]) return;

    const previous = rows.flatMap((row) => Object.values(row.images ?? {}));

    await removeBuiltImages(
        uc,
        rows[0].slug,
        new Set([...current, ...previous]),
        bounded(attempt.signal, 60_000),
    );
}
