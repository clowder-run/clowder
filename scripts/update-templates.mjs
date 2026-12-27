#!/usr/bin/env node
/**
 * Checks every pinned container image across `templates/` against its OCI registry
 * and updates Compose/Kubernetes manifests (and matching version folders) to the
 * newest release matching the same tag pattern.
 *
 * Usage:
 *   node scripts/update-templates.mjs [--dry-run] [--summary-file <path>]
 */

import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const TEMPLATES_DIR = join(ROOT, "templates");

const args = process.argv.slice(2);

const dryRun = args.includes("--dry-run");

const summaryIndex = args.indexOf("--summary-file");

const summaryFile = summaryIndex !== -1 ? args[summaryIndex + 1] : undefined;

const IMAGE_LINE = /^(\s*image:\s*)(["']?)([^"'\s#]+)\2(.*)$/gmu;

// Companion databases intentionally pinned to an older LTS branch.
const PINNED_BRANCH_PATTERNS = [/templates\/seafile\/versions\/.*\/db\/compose\.yaml$/u];

/** @returns {string[]} */
function collectTemplateFiles(dir) {
    /** @type {string[]} */
    const results = [];

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);

        if (entry.isDirectory()) {
            results.push(...collectTemplateFiles(full));
        } else if (
            entry.name === "compose.yaml" ||
            entry.name === "compose.yml" ||
            entry.name === "k8s.yaml"
        ) {
            results.push(full);
        }
    }

    return results.toSorted();
}

/**
 * Splits a Docker image reference into registry, repository, tag, and digest.
 * @param {string} image
 */
function parseImage(image) {
    const [withoutDigest, digest] = image.split("@");
    const firstSlash = withoutDigest.indexOf("/");
    const firstPart = firstSlash === -1 ? "" : withoutDigest.slice(0, firstSlash);

    const hasRegistry = firstSlash !== -1 && (firstPart.includes(".") || firstPart.includes(":"));

    const registry = hasRegistry ? firstPart : "registry-1.docker.io";
    const remainder = hasRegistry ? withoutDigest.slice(firstSlash + 1) : withoutDigest;

    const colonIndex = remainder.lastIndexOf(":");
    const rawRepo = colonIndex === -1 ? remainder : remainder.slice(0, colonIndex);
    const tag = colonIndex === -1 ? undefined : remainder.slice(colonIndex + 1);

    const repo =
        registry === "registry-1.docker.io" && !rawRepo.includes("/")
            ? `library/${rawRepo}`
            : rawRepo;

    return {
        registry,
        repo,
        tag,
        digest,
        rawName: withoutDigest.slice(0, withoutDigest.length - (tag ? tag.length + 1 : 0)),
    };
}

/**
 * Parses a pinned version tag into a comparable structure.
 * Returns null for floating tags (`latest`, `aio`, `18-alpine`, etc.).
 * @param {string} tag
 */
function parseVersionTag(tag) {
    // 1. Semver with prerelease number, e.g. `2.0.0-beta.95`
    const pre = /^(v?)(\d+)\.(\d+)\.(\d+)-([A-Za-z]+)\.(\d+)$/u.exec(tag);

    if (pre) {
        return {
            kind: "prerelease",
            prefix: pre[1],
            parts: [Number(pre[2]), Number(pre[3]), Number(pre[4]), Number(pre[6])],
            suffix: pre[5],
        };
    }

    // 2. Semver with fixed flavor suffix, e.g. `2.32.3-pg18`
    const suffixed = /^(v?)(\d+)\.(\d+)\.(\d+)(-[A-Za-z0-9._-]+)$/u.exec(tag);

    if (suffixed && !/-(alpha|beta|rc|dev|nightly)/iu.test(suffixed[5])) {
        return {
            kind: "semver-suffix",
            prefix: suffixed[1],
            parts: [Number(suffixed[2]), Number(suffixed[3]), Number(suffixed[4])],
            suffix: suffixed[5],
        };
    }

    // 3. Plain 3-part semver / calver, e.g. `v1.20.29`, `2026.12.9`, `17.0.4`
    const semver = /^(v?)(\d+)\.(\d+)\.(\d+)$/u.exec(tag);

    if (semver) {
        return {
            kind: "semver",
            prefix: semver[1],
            parts: [Number(semver[2]), Number(semver[3]), Number(semver[4])],
            suffix: "",
        };
    }

    // 4. Plain 2-part major.minor, e.g. `26.12`, `13.1`, `8.12`, `9.0`
    const majorMinor = /^(v?)(\d+)\.(\d+)$/u.exec(tag);

    if (majorMinor) {
        return {
            kind: "major-minor",
            prefix: majorMinor[1],
            parts: [Number(majorMinor[2]), Number(majorMinor[3])],
            suffix: "",
        };
    }

    return null;
}

/**
 * Compares two numeric version tuples.
 * @param {number[]} a
 * @param {number[]} b
 */
function compareParts(a, b) {
    const length = Math.max(a.length, b.length);

    for (let i = 0; i < length; i++) {
        const diff = (a[i] ?? 0) - (b[i] ?? 0);

        if (diff !== 0) return diff;
    }

    return 0;
}

/** @type {Map<string, string[]>} */
const tagCache = new Map();

/** @type {Map<string, string>} */
const tokenCache = new Map();

/** @type {string[]} */
const lookupErrors = [];

/**
 * Records a registry lookup failure so the run never silently succeeds on incomplete data.
 * @param {string} registry
 * @param {string} repo
 * @param {string} detail
 */
function recordLookupError(registry, repo, detail) {
    const message = `${registry}/${repo}: ${detail}`;

    if (!lookupErrors.includes(message)) {
        lookupErrors.push(message);
        console.error(`Registry lookup failed: ${message}`);
    }
}

/**
 * Fetches an OCI Bearer token from a `WWW-Authenticate` challenge header.
 * @param {string} header
 */
async function fetchBearerToken(header) {
    const cached = tokenCache.get(header);

    if (cached) return cached;

    const realm = /realm="([^"]+)"/u.exec(header)?.[1];

    if (!realm) return undefined;

    const url = new URL(realm);
    const service = /service="([^"]+)"/u.exec(header)?.[1];
    const scope = /scope="([^"]+)"/u.exec(header)?.[1];

    if (service) url.searchParams.set("service", service);

    if (scope) url.searchParams.set("scope", scope);

    const response = await fetch(url);

    if (!response.ok) return undefined;

    const body = await response.json();
    const token = body.token ?? body.access_token;

    if (token) tokenCache.set(header, token);

    return token;
}

/**
 * Performs an authenticated GET/HEAD against an OCI Distribution v2 endpoint.
 * @param {string} url
 * @param {string} method
 * @param {Record<string, string>} headers
 */
async function ociFetch(url, method, headers) {
    const first = await fetch(url, { method, headers });

    if (first.status !== 401) return first;

    const challenge = first.headers.get("www-authenticate");

    if (!challenge) return first;

    const token = await fetchBearerToken(challenge);

    if (!token) return first;

    return fetch(url, {
        method,
        headers: { ...headers, Authorization: `Bearer ${token}` },
    });
}

/**
 * Lists tags from Docker Hub's REST API (most recently updated first, up to 300 tags).
 * @param {string} repo
 * @returns {Promise<string[]>}
 */
async function listDockerHubTags(repo) {
    /** @type {string[]} */
    const tags = [];
    let nextUrl = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100&ordering=last_updated`;

    for (let page = 0; page < 3 && nextUrl; page++) {
        const response = await fetch(nextUrl);

        if (!response.ok) {
            recordLookupError("registry-1.docker.io", repo, `HTTP ${response.status}`);

            break;
        }

        const data = await response.json();

        for (const item of data.results ?? []) {
            if (item.name) tags.push(item.name);
        }

        nextUrl = data.next ?? "";
    }

    return tags;
}

/**
 * Lists tags from a standard OCI Distribution v2 registry (follows Link pagination).
 * @param {string} registry
 * @param {string} repo
 * @returns {Promise<string[]>}
 */
async function listOciTags(registry, repo) {
    /** @type {string[]} */
    const tags = [];
    let nextUrl = `https://${registry}/v2/${repo}/tags/list?n=1000`;

    for (let page = 0; page < 10 && nextUrl; page++) {
        const response = await ociFetch(nextUrl, "GET", { Accept: "application/json" });

        if (!response.ok) {
            recordLookupError(registry, repo, `HTTP ${response.status}`);

            break;
        }

        const data = await response.json();

        if (Array.isArray(data.tags)) tags.push(...data.tags);

        const link = response.headers.get("link");
        const nextPath = link ? /<([^>]+)>;\s*rel="next"/u.exec(link)?.[1] : undefined;

        nextUrl = nextPath ? new URL(nextPath, `https://${registry}`).href : "";
    }

    return tags;
}

/**
 * Returns available tags for `registry/repo` (cached across files).
 * @param {string} registry
 * @param {string} repo
 */
async function listTags(registry, repo) {
    const key = `${registry}/${repo}`;
    const cached = tagCache.get(key);

    if (cached) return cached;

    const tags =
        registry === "registry-1.docker.io"
            ? await listDockerHubTags(repo)
            : await listOciTags(registry, repo);

    tagCache.set(key, tags);

    return tags;
}

/**
 * Resolves the latest manifest digest for an `@sha256:...` pinned image.
 * @param {string} registry
 * @param {string} repo
 */
async function latestDigest(registry, repo) {
    const response = await ociFetch(`https://${registry}/v2/${repo}/manifests/latest`, "HEAD", {
        Accept: [
            "application/vnd.oci.image.index.v1+json",
            "application/vnd.docker.distribution.manifest.list.v2+json",
            "application/vnd.oci.image.manifest.v1+json",
            "application/vnd.docker.distribution.manifest.v2+json",
        ].join(", "),
    });

    if (!response.ok) {
        recordLookupError(registry, repo, `HEAD latest manifest HTTP ${response.status}`);

        return undefined;
    }

    return response.headers.get("docker-content-digest") ?? undefined;
}

/**
 * Finds the highest version tag compatible with `currentTag`.
 * @param {string} currentTag
 * @param {string[]} availableTags
 * @param {boolean} keepMajor
 */
function findBestTag(currentTag, availableTags, keepMajor) {
    const current = parseVersionTag(currentTag);

    if (!current) return undefined;

    let bestTag = currentTag;
    let bestParts = current.parts;

    for (const candidate of availableTags) {
        const parsed = parseVersionTag(candidate);

        if (!parsed) continue;

        if (parsed.kind !== current.kind) continue;

        if (parsed.prefix !== current.prefix) continue;

        if (parsed.suffix !== current.suffix) continue;

        if (keepMajor && parsed.parts[0] !== current.parts[0]) continue;

        if (compareParts(parsed.parts, bestParts) > 0) {
            bestTag = candidate;
            bestParts = parsed.parts;
        }
    }

    return bestTag === currentTag ? undefined : bestTag;
}

/**
 * Computes the matching version folder name when an app's version folder tracks
 * its major or major.minor image version (e.g. `1.20` -> `1.21`, `17` -> `18`).
 * @param {string} folder
 * @param {string} oldTag
 * @param {string} newTag
 */
function nextVersionFolder(folder, oldTag, newTag) {
    const oldParsed = parseVersionTag(oldTag);
    const newParsed = parseVersionTag(newTag);

    if (!oldParsed || !newParsed) return undefined;

    if (folder === `${oldParsed.parts[0]}.${oldParsed.parts[1]}`) {
        const next = `${newParsed.parts[0]}.${newParsed.parts[1]}`;

        return next === folder ? undefined : next;
    }

    if (folder === String(oldParsed.parts[0])) {
        const next = String(newParsed.parts[0]);

        return next === folder ? undefined : next;
    }

    return undefined;
}

async function main() {
    const files = collectTemplateFiles(TEMPLATES_DIR);
    /** @type {Array<{ file: string; from: string; to: string }>} */
    const updates = [];
    /** @type {Map<string, { from: string; to: string }>} */
    const folderRenames = new Map();

    for (const file of files) {
        const rel = relative(ROOT, file);

        if (PINNED_BRANCH_PATTERNS.some((pattern) => pattern.test(rel))) continue;

        const original = readFileSync(file, "utf8");
        const matches = [...original.matchAll(IMAGE_LINE)];
        let updated = original;

        for (const match of matches) {
            const image = match[3];
            const parsed = parseImage(image);

            // Digest-pinned image (e.g. wantguns/bin@sha256:...)
            if (parsed.digest && !parsed.tag) {
                const fresh = await latestDigest(parsed.registry, parsed.repo);

                if (fresh && fresh !== parsed.digest) {
                    const nextImage = `${parsed.rawName}@${fresh}`;

                    updated = updated.replaceAll(image, nextImage);
                    updates.push({ file: rel, from: image, to: nextImage });
                }

                continue;
            }

            if (!parsed.tag) continue;

            const version = parseVersionTag(parsed.tag);

            if (!version) continue;

            // Keep major version pinned for multi-service helpers like sdoc-server and companion DBs.
            // MySQL stays on its LTS: the next major (26) is a quarterly release.
            const keepMajor =
                rel.includes("/db/") ||
                parsed.repo === "library/mysql" ||
                parsed.repo.endsWith("/sdoc-server") ||
                parsed.repo.endsWith("/seafile-mc") ||
                parsed.repo.endsWith("/seafile-pro-mc");

            const tags = await listTags(parsed.registry, parsed.repo);
            const bestTag = findBestTag(parsed.tag, tags, keepMajor);

            if (!bestTag) continue;

            const nextImage = `${parsed.rawName}:${bestTag}`;

            updated = updated.replaceAll(image, nextImage);
            updates.push({ file: rel, from: image, to: nextImage });

            // Track matching version folder renames for top-level app compose files.
            const versionMatch = /^templates\/([^/]+)\/versions\/([^/]+)\/compose\.ya?ml$/u.exec(
                rel,
            );

            if (versionMatch) {
                const appId = versionMatch[1];
                const folder = versionMatch[2];
                const versionsDir = join(TEMPLATES_DIR, appId, "versions");

                // Only rename when this template has a single version folder.
                if (readdirSync(versionsDir).length === 1) {
                    const nextFolder = nextVersionFolder(folder, parsed.tag, bestTag);

                    if (nextFolder) {
                        folderRenames.set(join(versionsDir, folder), {
                            from: `templates/${appId}/versions/${folder}`,
                            to: `templates/${appId}/versions/${nextFolder}`,
                        });
                    }
                }
            }
        }

        if (updated !== original && !dryRun) {
            writeFileSync(file, updated);
        }
    }

    for (const [oldPath, { to }] of folderRenames) {
        if (!dryRun) {
            renameSync(oldPath, join(ROOT, to));
        }
    }

    if (lookupErrors.length > 0) {
        console.error(
            `Template check incomplete: ${lookupErrors.length} registry lookup(s) failed.`,
        );
        process.exitCode = 1;
    }

    if (updates.length === 0) {
        if (lookupErrors.length === 0) {
            console.log("All templates are up to date.");
        }

        return;
    }

    const uniqueByImage = new Map();

    for (const entry of updates) {
        uniqueByImage.set(`${entry.from} -> ${entry.to}`, entry);
    }

    const lines = [
        "Automated weekly update of pinned template container images.",
        "",
        "| File | Previous | Updated |",
        "| --- | --- | --- |",
        ...updates.map((u) => `| \`${u.file}\` | \`${u.from}\` | \`${u.to}\` |`),
    ];

    if (folderRenames.size > 0) {
        lines.push("", "### Renamed version folders", "");

        for (const { from, to } of folderRenames.values()) {
            lines.push(`- \`${from}\` → \`${to}\``);
        }
    }

    const markdown = `${lines.join("\n")}\n`;

    console.log(markdown);

    if (summaryFile) {
        writeFileSync(summaryFile, markdown);
    }

    console.log(
        `${dryRun ? "[dry-run] " : ""}Updated ${updates.length} image reference(s) (${uniqueByImage.size} unique).`,
    );
}

await main();
