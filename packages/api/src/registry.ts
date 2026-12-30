import { guardedHttpsRequest, type GuardedResponse } from "@clowder/s3/guarded-request";
import {
    DOCKER_HUB,
    parseImageReference,
    registryLabel,
    type ImageReference,
} from "@clowder/config/image-reference";
import type { DockerLogin } from "@clowder/uncloud/registry-logins";
import * as v from "valibot";
import { dockerHubImageSize } from "./docker-hub";

// Index types first, so a multi-platform tag pins the index and each machine pulls its own platform.
const MANIFEST_TYPES = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const DIGEST = /^sha256:[a-f0-9]{64}$/u;

const tokenSchema = v.union([
    v.object({ token: v.string() }),
    v.object({ access_token: v.string() }),
]);

// Registries are user input, so they get the S3 endpoint address policy.
function send(url: URL, method: "GET" | "HEAD", headers: Record<string, string>) {
    return guardedHttpsRequest(url, method, headers).catch(() => {
        throw new Error(`Couldn't reach ${url.host}.`);
    });
}

function header(response: GuardedResponse, name: string) {
    const value = response.headers[name];

    return Array.isArray(value) ? value[0] : value;
}

/** Where to fetch an anonymous token for a registry's `Bearer realm=...` challenge. */
export function tokenUrl(challenge: string) {
    const params = new Map(
        Array.from(challenge.matchAll(/(\w+)="([^"]*)"/gu), ([, key = "", value]) => [
            key.toLowerCase(),
            value,
        ]),
    );

    const realm = params.get("realm");

    if (!/^bearer /iu.test(challenge) || !realm?.startsWith("https://"))
        throw new Error("The registry asked for credentials. Only public images are supported.");

    const url = new URL(realm);

    for (const key of ["service", "scope"]) {
        const value = params.get(key);

        if (value) url.searchParams.set(key, value);
    }

    return url;
}

const basic = ({ username, password }: DockerLogin) =>
    `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

/** The `Authorization` a registry's challenge asks for: the login itself, or a token for it. */
async function authorization(challenge: string, login?: DockerLogin) {
    if (login && /^basic\b/iu.test(challenge)) return basic(login);

    if (login && !/realm="https:/iu.test(challenge))
        throw new Error("The registry doesn't take logins over HTTPS.");

    const response = await send(
        tokenUrl(challenge),
        "GET",
        login ? { Authorization: basic(login) } : {},
    );

    if (response.status !== 200)
        throw new Error(
            `The registry refused ${login ? "the login" : "an anonymous token"} (${response.status}).`,
        );

    const body = v.parse(tokenSchema, JSON.parse(response.text));

    return `Bearer ${"token" in body ? body.token : body.access_token}`;
}

/**
 * Signs in to a registry the way `docker login` does. Throws when it refuses. False when it lets
 * anyone in here and only asks for a login at a repository, so nothing was checked.
 */
export async function checkRegistryLogin(login: DockerLogin) {
    const url = new URL(`https://${login.registry}/v2/`);
    const first = await send(url, "GET", {});
    // GHCR names an example repository, which this login may not reach.
    const challenge = header(first, "www-authenticate")?.replace(/,?scope="[^"]*"/iu, "");
    const name = registryLabel(login.registry);

    if (first.status !== 200 && !(first.status === 401 && challenge))
        throw new Error(`${name} doesn't answer like a registry (${first.status}).`);

    const response = await send(url, "GET", {
        Authorization: challenge ? await authorization(challenge, login) : basic(login),
    });

    if (response.status !== 200) throw new Error(`${name} refused the login (${response.status}).`);

    return first.status === 401;
}

/** Requests something of `image`'s repository, signing in once when asked. */
function repositoryClient(image: string, reference: ImageReference, login?: DockerLogin) {
    let authorized: string | null = null;

    return async (method: "GET" | "HEAD", path: string) => {
        const url = new URL(`https://${reference.registry}/v2/${reference.repository}/${path}`);

        const request = () =>
            send(
                url,
                method,
                authorized
                    ? { Accept: MANIFEST_TYPES, Authorization: authorized }
                    : { Accept: MANIFEST_TYPES },
            );

        let response = await request();
        const challenge = header(response, "www-authenticate");

        if (response.status === 401 && challenge && !authorized) {
            authorized = await authorization(challenge, login);
            response = await request();
        }

        if (response.status === 404) throw new Error(`${image} was not found in its registry.`);

        if (response.status !== 200)
            throw new Error(`The registry answered ${response.status} for ${image}.`);

        return response;
    };
}

/** Requests `image`'s manifests by tag or digest. */
function manifests(image: string, reference: ImageReference, login?: DockerLogin) {
    const request = repositoryClient(image, reference, login);

    return (method: "GET" | "HEAD", tagOrDigest: string) =>
        request(method, `manifests/${tagOrDigest}`);
}

const tagsSchema = v.object({ tags: v.nullable(v.array(v.string())) });

// Without `n`, some registries answer with everything at once, more than a response may hold.
const TAGS_PER_PAGE = 1000;

const MAX_TAG_PAGES = 10;

/** Every tag of an image's repository. Throws when there are too many to tell the newest. */
export async function listImageTags(image: string, login?: DockerLogin) {
    const reference = parseImageReference(image);

    if (!reference) throw new Error(`${image} is not a valid image reference.`);

    const request = repositoryClient(image, reference, login);
    const tags: string[] = [];
    let last = "";

    for (let page = 0; page < MAX_TAG_PAGES; page += 1) {
        const query = new URLSearchParams({ n: String(TAGS_PER_PAGE), ...(last && { last }) });
        const response = await request("GET", `tags/list?${query}`);

        const found = v.parse(tagsSchema, JSON.parse(response.text)).tags ?? [];

        tags.push(...found);

        const next = /<([^>]+)>;\s*rel="?next"?/u.exec(header(response, "link") ?? "")?.[1];

        // A registry may leave the link out of a full page that isn't the last one.
        if (!next && found.length !== TAGS_PER_PAGE) return tags;

        // Only where to go on, never the address: the registry is untrusted.
        last =
            (next
                ? new URL(next, `https://${reference.registry}`).searchParams.get("last")
                : found.at(-1)) ?? "";

        if (!last) break;
    }

    throw new Error(`${image} has too many tags.`);
}

/** The digest an image's tag points at now. */
export async function imageDigest(image: string, login?: DockerLogin) {
    const reference = parseImageReference(image);

    if (!reference) throw new Error(`${image} is not a valid image reference.`);

    const response = await manifests(image, reference, login)("HEAD", reference.tag);

    // shortcut: assumes the registry returns the digest on HEAD, as Docker Hub, GHCR and Zot do;
    // hash a GET of the manifest if one doesn't.
    const digest = header(response, "docker-content-digest");

    if (!digest || !DIGEST.test(digest))
        throw new Error(`The registry did not return a digest for ${image}.`);

    return digest;
}

/**
 * Pins a public image to the digest its tag points at now, as `name:tag@sha256:...`.
 * An image that already names a digest is returned as is.
 */
export async function pinImageDigest(image: string) {
    const reference = parseImageReference(image);

    if (!reference) throw new Error(`${image} is not a valid image reference.`);

    if (reference.digest) return image;

    return `${reference.name}:${reference.tag}@${await imageDigest(image)}`;
}

const indexSchema = v.object({
    manifests: v.array(
        v.object({
            digest: v.string(),
            platform: v.optional(v.object({ os: v.string(), architecture: v.string() })),
        }),
    ),
});

const imageManifestSchema = v.object({
    config: v.object({ size: v.number() }),
    layers: v.array(v.object({ size: v.number() })),
});

/** The image an index points at for linux/amd64, or `null` when it has none. */
export function platformDigest(index: v.InferOutput<typeof indexSchema>) {
    // shortcut: assumes amd64 machines, like every machine Clowder provisions today; pass the
    // cluster's platform once arm machines join. Another entry may be an attestation, so none is guessed.
    const entry = index.manifests.find(
        ({ platform }) => platform?.os === "linux" && platform.architecture === "amd64",
    );

    // The registry is untrusted and the digest goes into the next URL.
    return entry && DIGEST.test(entry.digest) ? entry.digest : null;
}

/** A public image's compressed download size in bytes, as its registry reports it. */
export async function registryImageSize(image: string) {
    const reference = parseImageReference(image);

    if (!reference) throw new Error(`${image} is not a valid image reference.`);

    // Docker Hub counts every manifest GET as a pull, so ask its web API instead.
    if (reference.registry === DOCKER_HUB) return dockerHubImageSize(reference);

    const get = manifests(image, reference);
    let manifest = JSON.parse((await get("GET", reference.digest ?? reference.tag)).text);
    const index = v.safeParse(indexSchema, manifest);

    if (index.success) {
        const digest = platformDigest(index.output);

        if (!digest) throw new Error(`${image} has no linux/amd64 image.`);
        manifest = JSON.parse((await get("GET", digest)).text);
    }

    const { config, layers } = v.parse(imageManifestSchema, manifest);

    return layers.reduce((total, layer) => total + layer.size, config.size);
}
