import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Clowder from "@distilled.cloud/clowder";
import * as Effect from "effect/Effect";
import type { Providers } from "./Providers";
import { ClowderApiError, environmentOf, orUndefined, waitUntil } from "./Client";

export interface BucketProps {
    /** The project's id. Changing it replaces the bucket. */
    projectId: string;
    /** An environment of the project; production when left out. Changing it replaces the bucket. */
    environmentId?: string;
    /** The S3 connection it is provisioned from. Changing it replaces the bucket. */
    connectionId: string;
    // shortcut: name and description are only set on create, since /api/v1 can't rename a bucket; send them on update once it can.
    name: string;
    description?: string;
    /** The bucket's name at the provider. Changing it replaces the bucket. */
    bucket: string;
    /** The size limit in bytes; left out, the bucket has none. */
    quota?: number;
}

export interface BucketAttributes {
    bucketId: string;
    projectId: string;
    /** Production's is the project's id. */
    environmentId: string;
    connectionId: string;
    bucket: string;
    endpoint: string;
    region: string;
    forcePathStyle: boolean;
    quota: number | null;
}

type ApiBucket = Clowder.GetBucketResponse;

/**
 * An S3 bucket Clowder provisions from an S3 connection. Applies wait until it is ready.
 *
 * ```typescript
 * yield* Clowder.Bucket("uploads", {
 *     projectId: project.projectId,
 *     connectionId: storage.connectionId,
 *     name: "Uploads",
 *     bucket: "app-uploads",
 * });
 * ```
 */
export type Bucket = Resource<"Clowder.Bucket", BucketProps, BucketAttributes, never, Providers>;

export const Bucket = Resource<Bucket>("Clowder.Bucket");

const attributes = (bucket: ApiBucket): BucketAttributes => ({
    bucketId: bucket.id,
    projectId: bucket.projectId,
    environmentId: environmentOf(bucket),
    connectionId: bucket.connectionId,
    bucket: bucket.bucket,
    endpoint: bucket.endpoint,
    region: bucket.region,
    forcePathStyle: bucket.forcePathStyle,
    quota: bucket.quota,
});

const get = (bucketId: string) => Clowder.getBucket({ bucketId }).pipe(orUndefined);

const waitUntilReady = Effect.fn(function* (bucketId: string) {
    const bucket = yield* waitUntil(
        Clowder.getBucket({ bucketId }),
        ({ status }) => status !== "provisioning",
        "10 minutes",
    );

    // shortcut: /api/v1 can't retry a failed bucket, and recreating it would lose its objects, so a failed one fails every apply until it's retried in the dashboard or destroyed; retry it here once the API can.
    if (bucket.status !== "ready")
        return yield* new ClowderApiError({
            status: 0,
            message: `Bucket ${bucketId} is ${bucket.status}: ${bucket.error ?? "no error given"}`,
        });

    return bucket;
});

// Deletes the bucket at its provider in the background; it is gone once GET is a 404.
const remove = Effect.fn(function* (bucketId: string) {
    const deleted = yield* Clowder.deleteBucket({ bucketId }).pipe(orUndefined);

    if (deleted === undefined) return;

    // A deletion the provider refuses ends `failed` and stays: say why instead of waiting.
    const left = yield* waitUntil(
        get(bucketId),
        (bucket) => bucket === undefined || bucket.status === "failed",
        "10 minutes",
    );

    if (left)
        return yield* new ClowderApiError({
            status: 0,
            message: `Deleting bucket ${left.bucket} failed: ${left.error ?? "no error given"}`,
        });
});

const setQuota = Effect.fn(function* (bucket: ApiBucket, quota: number | null) {
    if (bucket.quota === quota) return bucket;

    return yield* Clowder.updateBucket({ bucketId: bucket.id, quota });
});

const create = Effect.fn(function* (props: BucketProps) {
    const request = {
        projectId: props.projectId,
        environmentId: props.environmentId,
        connectionId: props.connectionId,
        name: props.name,
        bucket: props.bucket,
        description: props.description,
    };

    const { id } = yield* Clowder.createBucket(request);

    // Alchemy keeps no state for a create that fails, so a bucket that fails to provision is
    // removed rather than left behind for the retry to trip over.
    // shortcut: when it failed on the connection's credentials, deleting fails on them too, so it stays `failed` and blocks deleting the connection; delete it in the dashboard, and retry here once /api/v1 can.
    return yield* waitUntilReady(id).pipe(
        Effect.flatMap((bucket) => setQuota(bucket, props.quota ?? null)),
        Effect.onError(() => remove(id).pipe(Effect.ignore)),
    );
});

export const BucketProvider = () =>
    Provider.succeed(
        Bucket,
        Bucket.Provider.of({
            stables: ["bucketId", "projectId", "environmentId", "connectionId", "bucket"],
            diff: ({ news, output }) =>
                Effect.sync(() => {
                    if (!isResolved(news) || !output) return undefined;

                    if (
                        news.projectId !== output.projectId ||
                        environmentOf(news) !== environmentOf(output) ||
                        news.connectionId !== output.connectionId ||
                        news.bucket !== output.bucket
                    )
                        return { action: "replace" } as const;

                    return undefined;
                }),
            reconcile: Effect.fn(function* ({ news, output }) {
                const observed = output && (yield* get(output.bucketId));

                if (!observed) return attributes(yield* create(news));

                return attributes(
                    yield* setQuota(yield* waitUntilReady(observed.id), news.quota ?? null),
                );
            }),
            delete: ({ output }) => remove(output.bucketId),
            read: Effect.fn(function* ({ output }) {
                if (!output?.bucketId) return undefined;
                const bucket = yield* get(output.bucketId);

                return bucket && attributes(bucket);
            }),
            // shortcut: /api/v1 has no bucket list, so `alchemy unsafe nuke` can't find buckets; list them once it does.
            list: () => Effect.succeed([]),
        }),
    );
