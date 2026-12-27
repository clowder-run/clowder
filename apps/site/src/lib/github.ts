import { gitConfig, type RepoStats } from "./shared";

const api = `https://api.github.com/repos/${gitConfig.user}/${gitConfig.repo}`;

/** Null when GitHub refuses. Never from the browser: it allows each IP 60 requests an hour, then every page logs an error. */
function fetchRepoStats(): Promise<RepoStats | null> {
    return fetch(api)
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => data && { stars: data.stargazers_count, forks: data.forks_count })
        .catch(() => null);
}

/** Fetched once per build (or dev server start), so the prerendered card has numbers. */
export const repoStats = await fetchRepoStats();

/** The template folders the latest release ships. Null when GitHub refuses. */
async function fetchReleasedTemplates(): Promise<Set<string> | null> {
    try {
        const latest = await fetch(`${api}/releases/latest`);

        if (!latest.ok) return null;

        const { tag_name: tag } = await latest.json();
        const folders = await fetch(`${api}/contents/templates?ref=${tag}`);

        if (!folders.ok) return null;

        return new Set((await folders.json()).map(({ name }: { name: string }) => name));
    } catch {
        return null;
    }
}

/** Fetched once per build too: the site builds from master, which can be ahead of the release people install. */
export const releasedTemplates = await fetchReleasedTemplates();
