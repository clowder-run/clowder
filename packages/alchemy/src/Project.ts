import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { orUndefined, request } from "./Client";

export interface ProjectProps {
    name: string;
    description?: string;
    /** The cluster the project deploys to, from the dashboard. Changing it replaces the project. */
    clusterId: string;
}

export interface ProjectAttributes {
    projectId: string;
    name: string;
    description: string | null;
    clusterId: string;
}

type ApiProject = { id: string; name: string; description: string | null; clusterId: string };

/**
 * A Clowder project: a group of resources deployed to one cluster.
 *
 * ```typescript
 * const project = yield* Clowder.Project("app", { name: "App", clusterId: "…" });
 * ```
 */
export type Project = Resource<"Clowder.Project", ProjectProps, ProjectAttributes>;

export const Project = Resource<Project>("Clowder.Project");

const attributes = (project: ApiProject): ProjectAttributes => ({
    projectId: project.id,
    name: project.name,
    description: project.description,
    clusterId: project.clusterId,
});

const get = (projectId: string) =>
    request<ApiProject>("GET", `/projects/${projectId}`).pipe(orUndefined);

export const ProjectProvider = () =>
    Provider.succeed(
        Project,
        Project.Provider.of({
            stables: ["projectId"],
            diff: ({ news, output }) =>
                Effect.sync(() => {
                    if (!isResolved(news)) return undefined;

                    if (output && news.clusterId !== output.clusterId)
                        return { action: "replace" } as const;

                    return undefined;
                }),
            reconcile: Effect.fn(function* ({ news, output }) {
                const observed = output && (yield* get(output.projectId));

                if (!observed)
                    return attributes(
                        yield* request<ApiProject>("POST", "/projects", {
                            name: news.name,
                            description: news.description,
                            clusterId: news.clusterId,
                        }),
                    );

                if (
                    observed.name === news.name &&
                    observed.description === (news.description ?? null)
                )
                    return attributes(observed);

                return attributes(
                    yield* request<ApiProject>("PATCH", `/projects/${observed.id}`, {
                        name: news.name,
                        description: news.description ?? null,
                    }),
                );
            }),
            // Removes every resource of the project from its cluster, then the project.
            delete: Effect.fn(function* ({ output }) {
                yield* request("DELETE", `/projects/${output.projectId}`).pipe(orUndefined);
            }),
            read: Effect.fn(function* ({ output }) {
                if (!output?.projectId) return undefined;
                const project = yield* get(output.projectId);

                return project && attributes(project);
            }),
            list: Effect.fn(function* () {
                const projects = yield* request<ApiProject[]>("GET", "/projects");

                return projects.map(attributes);
            }),
        }),
    );
