import { swr } from "@clowder/cache";
import { literalImages } from "@clowder/uncloud/compose-images";
import type { RegistryLogin } from "@clowder/db/registry-logins";
import { IMAGE_REGISTRY } from "@clowder/uncloud/build-spec";
import { parseImageReference, type ImageReference } from "@clowder/config/image-reference";
import { listImageTags } from "./registry";

export type ImageUpdate = { service: string; from: string; to: string };

/** `v1.2.3-alpine`: at least two numbers, since `18` alone already follows its newest release. */
const VERSION = /^(?<prefix>v?)(?<numbers>\d+(?:\.\d+)+)(?<suffix>-[A-Za-z][\w.-]*)?$/u;

const PRERELEASE =
    /[-.](?:alpha|beta|canary|dev|edge|next|nightly|pre|preview|rc|snapshot|test)(?:[-.\d]|$)/iu;

// `-ls260` and `-r3` count builds, so the newest version comes with another one.
const BUILD_NUMBER = /[-.](?:ls|r)\d+$/u;

// The data on disk belongs to a release series; the next one may convert it for good.
const DATABASES =
    /db\b|chroma|victoria|postgres|postgis|timescale|pgvector|mysql|mariadb|percona|mongo|clickhouse|redis|valkey|keydb|dragonfly|elasticsearch|opensearch|cassandra|scylla|couchdb|cockroach|influxdb|neo4j|qdrant|weaviate|milvus|meilisearch|typesense|rabbitmq|kafka|nats|pulsar|zookeeper|consul|vault|etcd|minio/u;

const POSTGRES = /postgres|postgis|timescale|pgvector/u;

// Its versions are releases of a whole system, every other one short-lived.
const DISTRIBUTIONS = /(?:^|\/)ubuntu$/u;

function parseVersion(tag: string) {
    const groups = VERSION.exec(tag)?.groups;

    if (!groups?.numbers) return null;

    const { prefix = "", numbers, suffix = "" } = groups;

    if (PRERELEASE.test(suffix) || BUILD_NUMBER.test(suffix)) return null;

    return { variant: `${prefix}|${suffix}`, numbers: numbers.split(".").map(Number) };
}

/** How many leading numbers an update keeps, or null when no update is safe to offer. */
function keptNumbers(repository: string, numbers: number[], database: boolean) {
    const [major = 0] = numbers;

    if (!database && !DATABASES.test(repository)) return major === 0 ? 2 : 1;

    // Since version 10, Postgres's second number is its bug fix release.
    const bugfix = POSTGRES.test(repository) && major >= 10 ? 1 : 2;

    return numbers.length > bugfix ? numbers.length - 1 : null;
}

/** The newest of `tags` that is a later release of `tag` in the same series, or null. */
export function newerTag(
    { repository, tag }: Pick<ImageReference, "repository" | "tag">,
    tags: readonly string[],
    database = false,
) {
    const current = parseVersion(tag);

    if (!current || DISTRIBUTIONS.test(repository)) return null;

    const { numbers, variant } = current;
    const kept = keptNumbers(repository, numbers, database);

    if (kept === null || kept >= numbers.length) return null;

    let newest = { tag, numbers };

    for (const candidate of tags) {
        const version = parseVersion(candidate);

        if (
            version?.variant !== variant ||
            version.numbers.length !== numbers.length ||
            version.numbers.some((number, index) => index < kept && number !== numbers[index])
        )
            continue;

        const differs = version.numbers.findIndex(
            (number, index) => number !== newest.numbers[index],
        );

        // A date among version numbers would win over every release.
        const isDate = version.numbers.some(
            (number, index) => number >= 100_000 && (numbers[index] ?? 0) < 100_000,
        );

        if (differs !== -1 && !isDate && version.numbers[differs]! > newest.numbers[differs]!)
            newest = { tag: candidate, numbers: version.numbers };
    }

    return newest.tag === tag ? null : newest.tag;
}

export const isDatabaseImage = (repository: string) => DATABASES.test(repository);

export const isPostgresImage = (repository: string) => POSTGRES.test(repository);

/** Keeps what a login may see apart in the cache: other organizations never get it, nor its next login. */
export function registryAccount(registry: string, logins: RegistryLogin[]) {
    const login = logins.find((saved) => saved.registry === registry);

    return login ? `:${login.id}:${login.updatedAt.getTime()}` : "";
}

/** The versions a repository has. None when its registry doesn't answer or refuses. */
function versionTags(
    image: string,
    { registry, repository }: ImageReference,
    logins: RegistryLogin[],
) {
    const login = logins.find((saved) => saved.registry === registry);

    return swr(
        `image-tags:${registry}/${repository}${registryAccount(registry, logins)}`,
        Math.floor(Date.now() / 600_000),
        () =>
            listImageTags(image, login).then(
                (tags) => tags.filter((tag) => parseVersion(tag)),
                () => [],
            ),
    );
}

/** The services of a Compose file whose image has a newer release in its series. */
export async function imageUpdates(
    compose: string,
    database: boolean,
    logins: RegistryLogin[],
): Promise<ImageUpdate[]> {
    let images: ReturnType<typeof literalImages>;

    try {
        images = literalImages(compose);
    } catch {
        // The canvas already says that it can't be read.
        return [];
    }

    // shortcut: asks about every image at once, limit it if registries start to refuse big projects.
    const updates = await Promise.all(
        images.map(async ({ service, image }) => {
            const reference = parseImageReference(image);

            if (
                !reference ||
                reference.digest ||
                reference.name.startsWith(`${IMAGE_REGISTRY}/`) ||
                !parseVersion(reference.tag)
            )
                return null;

            const to = newerTag(reference, await versionTags(image, reference, logins), database);

            return to && { service, from: image, to: `${reference.name}:${to}` };
        }),
    );

    return updates.flatMap((update) => update || []);
}
