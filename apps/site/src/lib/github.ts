import { gitConfig, type RepoStats } from "./shared";

/** Null when GitHub refuses. Never from the browser: it allows each IP 60 requests an hour, then every page logs an error. */
function fetchRepoStats(): Promise<RepoStats | null> {
    return fetch(`https://api.github.com/repos/${gitConfig.user}/${gitConfig.repo}`)
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => data && { stars: data.stargazers_count, forks: data.forks_count })
        .catch(() => null);
}

/** Fetched once per build (or dev server start), so the prerendered card has numbers. */
export const repoStats = await fetchRepoStats();
