import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Clowder from "@distilled.cloud/clowder";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import type { Providers } from "./Providers";
import { ClowderApiError, environmentOf, orUndefined, revealed, waitUntil } from "./Client";
import { composeSpec, containerKeys, type ContainerProps } from "./Container";

export type GitSource = {
    /** A Git connection's id, from the dashboard. Leave it out for a public repository. */
    connectionId?: string | null;
    repositoryUrl: string;
    branch: string;
    /** The Compose file or manifests in the repository. */
    path: string;
};

/**
 * Set `image` (and the other container props) for a single container, `spec` for your own Compose
 * file or manifests, or `git` to read one from a repository: exactly one of the three.
 */
export interface ResourceProps extends Partial<ContainerProps> {
    /** The project's id. Changing it replaces the resource. */
    projectId: string;
    /** An environment of the project; production when left out. Changing it replaces the resource. */
    environmentId?: string;
    name: string;
    description?: string;
    /** A Compose file, or manifests on a Kubernetes cluster. */
    spec?: string;
    /** Reads the spec from a repository instead of `spec`. */
    git?: GitSource;
    /**
     * Every Variable of the resource. Compose interpolates them at deploy: `${NAME}` reads one,
     * and a resource with one service, like an `image` one, gets them all as its environment.
     * A Compose `spec`'s `environment` entries move here on save.
     */
    variables?: Record<string, string>;
}

type DeploymentStatus = Clowder.GetDeploymentResponseStatus;

export interface ResourceAttributes {
    resourceId: string;
    projectId: string;
    /** Production's is the project's id. */
    environmentId: string;
    type: "compose" | "database" | "manifests";
    name: string;
    description: string | null;
    /** The saved spec. A Compose `environment` has moved into `variables`. */
    spec: string | null;
    git: (GitSource & { revision: string }) | null;
    variables: Record<string, string>;
    /**
     * The variables Clowder adds, as the dashboard lists them: `<SERVICE>_INTERNAL_HOST`,
     * `<SERVICE>_SERVICE_NAME`, `<SERVICE>_PUBLIC_DOMAIN`, `CLOWDER_DOMAIN`, ... `<SERVICE>` is the
     * service key uppercased with `_` for anything else; an `image` resource's one service is its
     * logical id. Read-only, and empty for manifests.
     */
    builtins: Record<string, string>;
    /** The deployment that shipped the current configuration. */
    deploymentId: string | null;
}

/**
 * A resource as `/api/v1` returns it, with its Variables and built-ins revealed: they compare as
 * plain strings below, where every `Redacted` value would look alike.
 */
const plain = (resource: Clowder.GetResourceResponse & { valuesHidden?: boolean }) => ({
    ...resource,
    environmentId: environmentOf(resource),
    variables: revealed(resource.variables),
    builtins: revealed(resource.builtins),
});

type ApiResource = ReturnType<typeof plain>;

/**
 * A container, a Compose app, or Kubernetes manifests, in a Clowder project. Every apply that
 * changes it deploys it and waits until the deployment is ready.
 *
 * ```typescript
 * yield* Clowder.Resource("web", {
 *     projectId: project.projectId,
 *     name: "web",
 *     image: "nginx",
 *     ports: [{ internal: 80, hostname: "shop.example.com" }],
 * });
 * ```
 *
 * Services reach each other by the hosts in `builtins`:
 *
 * ```typescript
 * const db = yield* Clowder.Resource("db", { projectId, name: "db", image: "postgres:18" });
 *
 * yield* Clowder.Resource("app", {
 *     projectId,
 *     name: "app",
 *     image: "ghcr.io/acme/app",
 *     variables: { DATABASE_HOST: db.builtins.DB_INTERNAL_HOST! },
 * });
 * ```
 */
export type ClowderResource = Resource<
    "Clowder.Resource",
    ResourceProps,
    ResourceAttributes,
    never,
    Providers
>;

export const ClowderResource = Resource<ClowderResource>("Clowder.Resource");

const attributes = ({ id, latestDeployment, ...resource }: ApiResource): ResourceAttributes => ({
    resourceId: id,
    ...resource,
    deploymentId: latestDeployment?.id ?? null,
});

/** What a save can change: two resources with the same one deploy the same thing. */
const saved = (resource: Omit<ResourceAttributes, "resourceId" | "deploymentId">) =>
    JSON.stringify([
        resource.name,
        resource.description,
        resource.spec,
        resource.git,
        resource.variables,
    ]);

/** Fails when the key can't read the resource's values, since a change to one would go unnoticed. */
const comparable = Effect.fn(function* (resource: { valuesHidden?: boolean }) {
    if (resource.valuesHidden)
        return yield* new ClowderApiError({
            status: 403,
            message:
                "This API key can't read the values of variables, which Alchemy compares to find changes. Give it the Secrets permission on resources.",
        });
});

const get = Effect.fn(function* (resourceId: string) {
    const resource = yield* Clowder.getResource({ resourceId }).pipe(
        Effect.map(plain),
        orUndefined,
    );

    if (resource) yield* comparable(resource);

    return resource;
});

/** An `image` resource's one Compose service is named after its logical id, which never changes. */
const body = Effect.fn(function* (props: ResourceProps, service: string) {
    if (props.image !== undefined && (props.spec !== undefined || props.git))
        return yield* new ClowderApiError({
            status: 0,
            message: `Resource ${service}: set one of image, spec or git.`,
        });

    const unused =
        props.image === undefined && containerKeys.find((key) => props[key] !== undefined);

    if (unused)
        return yield* new ClowderApiError({
            status: 0,
            message: `Resource ${service}: ${unused} only applies to an image resource.`,
        });

    const variables = props.variables ?? (props.image === undefined ? undefined : {});

    return {
        name: props.name,
        description: props.description,
        spec:
            props.image === undefined
                ? props.spec
                : composeSpec(service, { ...props, image: props.image }),
        git: props.git,
        // An image resource has no Compose `environment` to keep, so a removed prop clears its Variables.
        // The SDK takes them `Redacted`, and reveals them only on the wire.
        variables: variables && Record.map(variables, (value) => Redacted.make(value)),
    };
});

const settled = (deployment: { status: DeploymentStatus }) =>
    deployment.status !== "queued" && deployment.status !== "running";

const finished = (deploymentId: string) =>
    waitUntil(Clowder.getDeployment({ deploymentId }), settled, "30 minutes");

const waitForDeployment = Effect.fn(function* (deploymentId: string) {
    const deployment = yield* finished(deploymentId);

    if (deployment.status !== "ready")
        return yield* new ClowderApiError({
            status: 0,
            message: `Deployment ${deploymentId} ${deployment.status}: ${deployment.error ?? "no error given"}`,
        });
});

/** Deploys what is saved, waits until it is ready, and reads the resource back. */
const deploy = Effect.fn(function* (resourceId: string) {
    const deployment = yield* Clowder.deployResource({ resourceId });

    yield* waitForDeployment(deployment.id);

    const resource = yield* get(resourceId);

    if (!resource)
        return yield* new ClowderApiError({
            status: 404,
            message: `Resource ${resourceId} was deleted while it deployed.`,
        });

    return attributes(resource);
});

export const ResourceProvider = () =>
    Provider.succeed(
        ClowderResource,
        ClowderResource.Provider.of({
            // Not `type`: a deploy turns a Compose file with `x-clowder.engine` into a database.
            stables: ["resourceId", "projectId", "environmentId"],
            diff: ({ news, output }) =>
                Effect.sync(() => {
                    if (!isResolved(news)) return undefined;

                    if (
                        output &&
                        (news.projectId !== output.projectId ||
                            environmentOf(news) !== environmentOf(output))
                    )
                        return { action: "replace" } as const;

                    return undefined;
                }),
            reconcile: Effect.fn(function* ({ id, news, output }) {
                const fields = yield* body(news, id);
                const observed = output && (yield* get(output.resourceId));

                if (!observed) {
                    const request = {
                        projectId: news.projectId,
                        environmentId: news.environmentId,
                        ...fields,
                    };

                    const created = yield* Clowder.createResource(request);

                    // Alchemy keeps no state for a create that fails, so a resource whose first
                    // deployment fails is removed rather than left behind for the retry to duplicate.
                    // shortcut: state lost between this POST and Alchemy saving it still duplicates the resource, since nothing marks it as ours; mark it once /api/v1 has labels.
                    return yield* comparable(plain(created)).pipe(
                        Effect.andThen(deploy(created.id)),
                        Effect.onError(() =>
                            Clowder.deleteResource({ resourceId: created.id }).pipe(Effect.ignore),
                        ),
                    );
                }

                // Sent whole every time: values equal to the saved ones are no changes. Comparing
                // locally can't work, since a Compose `environment` moves into Variables on save.
                // Fields left out keep their saved value, so a null description or git clears it.
                const patched = plain(
                    yield* Clowder.updateResource({
                        resourceId: observed.id,
                        ...fields,
                        description: fields.description ?? null,
                        git: fields.git ?? null,
                    }),
                );

                // Also against the last apply's output, in case that apply saved this config but
                // failed to start its deployment.
                const changed =
                    saved(patched) !== saved(observed) || saved(patched) !== saved(output);

                const latest = observed.latestDeployment;
                const inFlight = latest && !settled(latest);

                // One already in flight (a dashboard deploy, a Git push) may ship this very config.
                if (inFlight) yield* finished(latest.id);
                const current = (inFlight && (yield* get(observed.id))) || patched;

                // Saved isn't running: the dashboard may have saved this config without deploying it.
                // shortcut: Variables saved in the dashboard without a deploy aren't caught; compare them once /api/v1 returns the deployed ones.
                const deployed =
                    current.latestDeployment?.status === "ready" &&
                    current.spec === current.deployedSpec;

                if (changed || !deployed) return yield* deploy(observed.id);

                return attributes(current);
            }),
            // Removes the resource's services from its cluster, then the resource. Volumes stay.
            delete: Effect.fn(function* ({ output }) {
                yield* Clowder.deleteResource({ resourceId: output.resourceId }).pipe(orUndefined);
            }),
            read: Effect.fn(function* ({ output }) {
                if (!output?.resourceId) return undefined;
                const resource = yield* get(output.resourceId);

                return resource && attributes(resource);
            }),
            list: Effect.fn(function* () {
                const projects = yield* Clowder.listProjects({});

                const resources = yield* Effect.forEach(
                    projects,
                    (project) => Clowder.listResources({ projectId: project.id }),
                    { concurrency: 5 },
                );

                return resources.flat().map((resource) => attributes(plain(resource)));
            }),
        }),
    );
