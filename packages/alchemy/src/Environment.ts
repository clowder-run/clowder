import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Clowder from "@distilled.cloud/clowder";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import type { Providers } from "./Providers";
import { ClowderApiError, orUndefined } from "./Client";

export interface EnvironmentProps {
    /** The project's id. Changing it replaces the environment. */
    projectId: string;
    /** Lowercase letters, digits and dashes. Every project already has `production`. */
    name: string;
}

export interface EnvironmentAttributes {
    environmentId: string;
    projectId: string;
    name: string;
}

/**
 * Another environment of a project, next to the `production` it starts with. It starts empty:
 * pass its id to the resources and buckets that belong in it.
 *
 * ```typescript
 * const staging = yield* Clowder.Environment("staging", {
 *     projectId: project.projectId,
 *     name: "staging",
 * });
 *
 * yield* Clowder.Resource("web-staging", {
 *     projectId: project.projectId,
 *     environmentId: staging.environmentId,
 *     name: "web",
 *     image: "nginx",
 * });
 * ```
 */
export type Environment = Resource<
    "Clowder.Environment",
    EnvironmentProps,
    EnvironmentAttributes,
    never,
    Providers
>;

export const Environment = Resource<Environment>("Clowder.Environment");

type ApiEnvironment = { id: string; projectId: string; name: string };

// shortcut: @distilled.cloud/clowder has no environment operations yet, and these lack its retries; use its own once it is generated from a spec that has them.
const request = Effect.fn(function* (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: { name: string },
) {
    const { url, apiKey } = yield* Effect.flatten(Clowder.Credentials);

    const bare = HttpClientRequest.make(method)(`${url}/api/v1${path}`).pipe(
        HttpClientRequest.setHeader("x-api-key", Redacted.value(apiKey)),
    );

    const response = yield* HttpClient.execute(
        body ? HttpClientRequest.bodyJsonUnsafe(bare, body) : bare,
    );

    if (response.status >= 200 && response.status < 300) return yield* response.json;

    const message = yield* response.text;

    if (response.status === 404) return yield* new Clowder.NotFound({ code: 404, message });

    return yield* new ClowderApiError({ status: response.status, message });
});

const one = (...args: Parameters<typeof request>) =>
    request(...args).pipe(
        // SAFETY: every environment route but list and delete answers with one environment.
        Effect.map((environment) => environment as ApiEnvironment),
    );

const listOf = (projectId: string) =>
    request("GET", `/projects/${projectId}/environments`).pipe(
        // SAFETY: the list route's contract in /api/v1.
        Effect.map((environments) => environments as ApiEnvironment[]),
    );

const attributes = (environment: ApiEnvironment): EnvironmentAttributes => ({
    environmentId: environment.id,
    projectId: environment.projectId,
    name: environment.name,
});

const get = (environmentId: string) =>
    one("GET", `/environments/${environmentId}`).pipe(orUndefined);

export const EnvironmentProvider = () =>
    Provider.succeed(
        Environment,
        Environment.Provider.of({
            stables: ["environmentId", "projectId"],
            diff: ({ news, output }) =>
                Effect.sync(() => {
                    if (!isResolved(news)) return undefined;

                    if (output && news.projectId !== output.projectId)
                        return { action: "replace" } as const;

                    return undefined;
                }),
            reconcile: Effect.fn(function* ({ news, output }) {
                const { projectId, name } = news;
                const observed = output && (yield* get(output.environmentId));

                if (!observed)
                    return attributes(
                        yield* one("POST", `/projects/${projectId}/environments`, { name }),
                    );

                if (observed.name === name) return attributes(observed);

                return attributes(yield* one("PATCH", `/environments/${observed.id}`, { name }));
            }),
            // Removes every resource of the environment from its cluster, then the volumes they left
            // behind (with their data), then the environment, like deleting a project.
            delete: Effect.fn(function* ({ output }) {
                yield* request("DELETE", `/environments/${output.environmentId}`).pipe(orUndefined);
            }),
            read: Effect.fn(function* ({ output }) {
                if (!output?.environmentId) return undefined;
                const environment = yield* get(output.environmentId);

                return environment && attributes(environment);
            }),
            list: Effect.fn(function* () {
                const projects = yield* Clowder.listProjects({});

                const environments = yield* Effect.forEach(
                    projects,
                    (project) => listOf(project.id),
                    { concurrency: 5 },
                );

                // Not production, which goes with its project.
                return environments
                    .flat()
                    .flatMap((environment) =>
                        environment.id === environment.projectId ? [] : [attributes(environment)],
                    );
            }),
        }),
    );
