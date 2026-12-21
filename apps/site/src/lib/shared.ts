export const appName = "Clowder";

export const docsRoute = "/docs";

/** The API reference, rendered from openapi-v1.json (pages/docs/api.astro). */
export const apiReferenceRoute = `${docsRoute}/api`;

export const gitConfig = {
    user: "clowder-run",
    repo: "clowder",
    branch: "master",
};

/** Public: the pricing page shows it. */
export const contactEmail = "hello@clowder.run";

export interface RepoStats {
    stars: number;
    forks: number;
}
