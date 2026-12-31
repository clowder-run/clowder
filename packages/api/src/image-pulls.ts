import { swr } from "@clowder/cache";
import {
    imageKey,
    parseImageReference,
    type ImageReference,
} from "@clowder/config/image-reference";
import type { Database } from "@clowder/db";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import {
    clusters,
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import type { RegistryLogin } from "@clowder/db/registry-logins";
import { IMAGE_REGISTRY } from "@clowder/uncloud/build-spec";
import { prefixName, resourceComposePrefix } from "@clowder/uncloud/compose";
import { pullableImages } from "@clowder/uncloud/compose-images";
import { unwrap, type UcClient } from "@clowder/uncloud";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";
import { uncloudClient } from ".";
import { isDatabaseImage, isPostgresImage, registryAccount } from "./image-updates";
import { imageDigest } from "./registry";

export type ImagePull = { service: string; from: string };

/** Compose files whose services may run an older image than their tag names now. */
export type PullCandidate = {
    compose: string;
    prefix: string | undefined;
    database: boolean;
    /** Only these services, instead of all of them. */
    services?: string[];
};

type Resource = typeof resources.$inferSelect;

type LiveDeployment = { id: string; prefix: string };

/** The deployment each resource runs, and the prefix its services were started with. */
export async function liveDeployments(
    db: Pick<Database, "selectDistinctOn">,
    resourceIds: string[],
): Promise<Map<string, LiveDeployment>> {
    const rows = await db
        .selectDistinctOn([deployments.resourceId], {
            resourceId: resources.id,
            id: deployments.id,
            prefix: resourceDeploymentInputs.prefix,
        })
        .from(deployments)
        .innerJoin(resources, eq(resources.id, deployments.resourceId))
        .innerJoin(
            resourceDeploymentInputs,
            eq(resourceDeploymentInputs.deploymentId, deployments.id),
        )
        .where(
            and(
                inArray(deployments.resourceId, resourceIds),
                eq(deployments.name, "DeployResource"),
                eq(deployments.status, "ready"),
            ),
        )
        .orderBy(deployments.resourceId, ...liveDeploymentFirst);

    return new Map(rows.map(({ resourceId, ...live }) => [resourceId, live]));
}

/** What `imagePulls` needs to know about a resource: what its next deploy ships, and how `live` named it. */
export const pullCandidate = (
    resource: Pick<Resource, "spec" | "draftSpec" | "slug" | "settings" | "type">,
    live: LiveDeployment | undefined,
): PullCandidate => ({
    compose: resource.draftSpec ?? resource.spec ?? "",
    prefix: live ? live.prefix || undefined : resourceComposePrefix(resource),
    database: resource.type === "database",
});

/** The sidecar of the cluster a project runs on. */
export async function projectCluster(db: Pick<Database, "select">, projectId: string) {
    const [cluster] = await db
        .select({
            sidecarUrl: clusters.sidecarUrl,
            sidecarToken: clusters.sidecarToken,
            sidecarCertificate: clusters.sidecarCertificate,
        })
        .from(clusters)
        .innerJoin(projects, eq(projects.clusterId, clusters.id))
        .where(eq(projects.id, projectId));

    if (!cluster) throw new ORPCError("NOT_FOUND", { message: "Cluster not found." });

    return uncloudClient(cluster);
}

const FULL_VERSION = /^v?\d+\.\d+\.\d+/u;

const SERIES = /^v?(?<numbers>\d+(?:\.\d+)*)(?:-[A-Za-z][\w.-]*)?$/u;

/** Whether a tag moves to newer images that are safe to pull. */
export function followsTag({ repository, tag, digest }: ImageReference, database = false) {
    if (digest || FULL_VERSION.test(tag)) return false;

    if (!database && !isDatabaseImage(repository)) return true;

    // `latest` or `mysql:8` may move to a series that converts the data for good.
    const numbers = SERIES.exec(tag)?.groups?.numbers?.split(".") ?? [];
    const series = isPostgresImage(repository) && Number(numbers[0]) >= 10 ? 1 : 2;

    return numbers.length >= series;
}

const containerSchema = v.object({
    Image: v.string(),
    State: v.object({ Running: v.boolean() }),
    Config: v.object({ Image: v.string() }),
});

const imageSchema = v.object({ Id: v.string(), RepoDigests: v.nullish(v.array(v.string())) });

const loginOf = (registry: string, logins: RegistryLogin[]) =>
    logins.find((login) => login.registry === registry);

async function runningImages(uc: UcClient, timeout: number) {
    const signal = AbortSignal.timeout(timeout);

    const [services, machines] = await Promise.all([
        unwrap(uc.GET("/api/v1/services", { signal })),
        unwrap(uc.GET("/api/v1/images", { signal })),
    ]);

    const stores = new Map(machines.items.map((item) => [item.metadata?.machineId, item]));

    return new Map(
        services.items.map(({ name, containers }) => [
            name,
            containers.flatMap(({ machineId, container }) => {
                const parsed = v.safeParse(containerSchema, container);
                const store = stores.get(machineId);

                if (!parsed.success || !parsed.output.State.Running || !store) return [];

                const { Image: id, Config } = parsed.output;

                const digests = store.images.flatMap((image) => {
                    const found = v.safeParse(imageSchema, image);

                    return found.success && found.output.Id === id
                        ? (found.output.RepoDigests ?? []).map((name) => name.split("@")[1])
                        : [];
                });

                // The containerd store names an image after the digest its registry has. Docker's
                // older one doesn't, and without a digest there's nothing to compare.
                if (!store.containerdStore && digests.length === 0) return [];

                return [{ id, image: Config.Image, digests: new Set([id, ...digests]) }];
            }),
        ]),
    );
}

/** What a tag points at now, or null when its registry doesn't say. `running` are the images that run it. */
function currentDigest(
    image: string,
    { registry, repository, tag }: ImageReference,
    logins: RegistryLogin[],
    running: string[],
) {
    // A deploy may just have pulled an image newer than the cached one, so new containers ask again.
    const key = `image-digest:${registry}/${repository}:${tag}:${running.toSorted().join()}`;

    return swr(`${key}${registryAccount(registry, logins)}`, Math.floor(Date.now() / 600_000), () =>
        imageDigest(image, loginOf(registry, logins)).catch(() => null),
    );
}

function candidates({ compose, database, services }: PullCandidate) {
    let images: ReturnType<typeof pullableImages>;

    try {
        images = pullableImages(compose);
    } catch {
        // The canvas already says that it can't be read.
        return [];
    }

    return images.flatMap(({ service, image }) => {
        const reference = parseImageReference(image);

        return reference &&
            (!services || services.includes(service)) &&
            !reference.name.startsWith(`${IMAGE_REGISTRY}/`) &&
            followsTag(reference, database)
            ? [{ service, image, reference }]
            : [];
    });
}

/**
 * The services of each Compose file that run an older image than their tag names now, in the order
 * of `files`. `fresh` asks the registries again instead of trusting what they said minutes ago, and
 * throws when one doesn't answer.
 */
export async function imagePulls(
    uc: UcClient,
    files: PullCandidate[],
    logins: RegistryLogin[],
    { fresh = false } = {},
): Promise<ImagePull[][]> {
    const wanted = files.map(candidates);

    if (wanted.every((images) => images.length === 0)) return wanted.map(() => []);

    const running = await runningImages(uc, fresh ? 10_000 : 5_000);

    return Promise.all(
        wanted.map(async (images, index) => {
            const pulls = await Promise.all(
                images.map(async ({ service, image, reference }) => {
                    // One started before the tag was changed says nothing about it.
                    const containers = (
                        running.get(prefixName(service, files[index]!.prefix)) ?? []
                    ).filter((container) => imageKey(container.image) === imageKey(image));

                    if (containers.length === 0) return null;

                    const digest = await (fresh
                        ? imageDigest(image, loginOf(reference.registry, logins))
                        : currentDigest(
                              image,
                              reference,
                              logins,
                              containers.map(({ id }) => id),
                          ));

                    return digest && containers.some(({ digests }) => !digests.has(digest))
                        ? { service, from: image }
                        : null;
                }),
            );

            return pulls.flatMap((pull) => pull ?? []);
        }),
    );
}
