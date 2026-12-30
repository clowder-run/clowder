import * as v from "valibot";
import {
    DOCKER_HUB,
    DOCKER_HUB_ALIASES,
    parseImageReference,
    type ImageReference,
} from "@clowder/config/image-reference";

const HUB = "https://hub.docker.com";

// Docker Hub serves browsers without credentials; identify as one and nothing more.
const HEADERS = {
    "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
};

const TIMEOUT = 5_000;

// Larger logos are skipped instead of stored in the resource row.
const MAX_LOGO_BYTES = 512 * 1024;

const searchSchema = v.object({
    results: v.array(
        v.object({
            repo_name: v.string(),
            short_description: v.nullish(v.string()),
            pull_count: v.nullish(v.number()),
            is_official: v.nullish(v.boolean()),
        }),
    ),
});

export type DockerHubImage = {
    /** The reference to pull: `postgres` for official images, `owner/name` otherwise. */
    image: string;
    description: string | null;
    official: boolean;
    pulls: number;
    /** Redirects to the logo, or 404s when the repository has none. */
    logo: string;
};

/**
 * The Docker Hub repository `image` pulls from, as `namespace/name`, or `null` for other registries.
 * `postgres:18` is `library/postgres`; `ghcr.io/org/app` is `null`.
 */
export function dockerHubRepository(image: string) {
    const reference = parseImageReference(image.trim().toLowerCase());

    // A bare `docker.io` names the registry, not an image in it.
    if (!reference || reference.registry !== DOCKER_HUB || DOCKER_HUB_ALIASES.has(reference.name))
        return null;

    return reference.repository;
}

/** The Docker Hub logo URL for a `namespace/name` repository. */
export function dockerHubLogoUrl(repository: string) {
    return `${HUB}/api/media/repos_logo/v1/${encodeURIComponent(repository)}?type=logo`;
}

/** Docker Hub repositories matching `query`; empty when Docker Hub is unreachable. */
export async function searchDockerHub(query: string, limit: number) {
    const url = new URL("/v2/search/repositories/", HUB);
    url.searchParams.set("query", query);
    url.searchParams.set("page_size", String(limit));

    try {
        const response = await fetch(url, {
            headers: HEADERS,
            signal: AbortSignal.timeout(TIMEOUT),
        });

        if (!response.ok) return [];

        const parsed = v.safeParse(searchSchema, await response.json());

        if (!parsed.success) return [];

        return parsed.output.results.map((result): DockerHubImage => ({
            image: result.repo_name,
            description: result.short_description || null,
            official: result.is_official ?? false,
            pulls: result.pull_count ?? 0,
            logo: dockerHubLogoUrl(
                result.repo_name.includes("/") ? result.repo_name : `library/${result.repo_name}`,
            ),
        }));
    } catch {
        return [];
    }
}

/** `image`'s Docker Hub logo as a data URI, or `null` when it has none or Docker Hub fails. */
export async function fetchDockerHubLogo(image: string) {
    const repository = dockerHubRepository(image);

    if (!repository) return null;

    try {
        const response = await fetch(dockerHubLogoUrl(repository), {
            headers: HEADERS,
            signal: AbortSignal.timeout(TIMEOUT),
        });

        const type = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";

        if (!response.ok || !type.startsWith("image/")) return null;

        const bytes = Buffer.from(await response.arrayBuffer());

        if (bytes.byteLength > MAX_LOGO_BYTES) return null;

        return `data:${type};base64,${bytes.toString("base64")}`;
    } catch {
        return null;
    }
}

const tagSchema = v.object({
    full_size: v.nullish(v.number()),
    digest: v.nullish(v.string()),
    images: v.array(v.object({ os: v.string(), architecture: v.string(), size: v.number() })),
});

/** A Docker Hub tag's compressed linux/amd64 size; a pinned digest must still be the tag's. */
export async function dockerHubImageSize(reference: ImageReference) {
    const url = new URL(
        `/v2/repositories/${reference.repository}/tags/${encodeURIComponent(reference.tag)}`,
        HUB,
    );

    const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT) });

    if (response.status === 404)
        throw new Error(`${reference.name}:${reference.tag} was not found on Docker Hub.`);

    if (!response.ok) throw new Error(`Docker Hub answered ${response.status}.`);

    const tag = v.parse(tagSchema, await response.json());

    // The API only answers by tag, so a digest the tag has moved on from has no size here.
    if (reference.digest && tag.digest !== reference.digest)
        throw new Error(
            `${reference.name}@${reference.digest} is no longer ${reference.tag} on Docker Hub.`,
        );

    const image = tag.images.find(
        ({ os, architecture }) => os === "linux" && architecture === "amd64",
    );

    const size = image?.size ?? tag.full_size;

    if (size == null) throw new Error(`Docker Hub has no size for ${reference.name}.`);

    return size;
}
