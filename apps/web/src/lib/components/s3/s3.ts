import type { AppRouterClient } from "@clowder/api/routers/index";
import { resourceHref } from "$lib/api/hrefs";
import type { AttentionItem } from "$lib/components/shared/attention-list.svelte";
import { bytes, usageLevel } from "$lib/observability";
import { s3Providers } from "@clowder/s3/providers";

export type S3Connection = Awaited<ReturnType<AppRouterClient["s3"]["get"]>>;

/** One that isn't `readable` is in a project or cluster the viewer can't see, so only its name is known. */
export type S3Bucket = S3Connection["buckets"][number];

/** Where a bucket is managed: on the canvas, or by the cluster whose backups it keeps. */
export function bucketHref({ backupCluster, projectId, resourceId, environmentId }: S3Bucket) {
    return backupCluster
        ? `/clusters/${backupCluster.id}?tab=backups`
        : resourceHref(projectId, resourceId, environmentId);
}

/** How full a bucket with a storage limit is, in percent. */
export function bucketFill({ usage, quota }: Pick<S3Bucket, "usage" | "quota">) {
    return quota ? Math.min(100, (100 * (usage?.size ?? 0)) / quota) : null;
}

/** What's wrong with a connection or its buckets, each with what fixes it. */
export function s3Problems(
    connection: S3Connection,
    editHref: string,
    limitHref: (bucket: S3Bucket) => string,
): AttentionItem[] {
    const items: AttentionItem[] = [];

    if (connection.lastTestStatus === "failure")
        items.push({
            level: "error",
            title: "The last test failed",
            detail: connection.lastTestError ?? undefined,
            action: { label: "Edit", href: editHref },
        });

    for (const bucket of connection.buckets) {
        if (bucket.status === "failed")
            items.push({
                level: "error",
                title: `${bucket.name} failed`,
                detail: bucket.error ?? undefined,
                action: bucket.readable ? { label: "Open", href: bucketHref(bucket) } : undefined,
            });

        const fill = bucketFill(bucket);

        if (fill === null || usageLevel("disk", fill) === "normal") continue;

        const left = bytes(Math.max(0, (bucket.quota ?? 0) - (bucket.usage?.size ?? 0)));

        items.push({
            level: "warning",
            title: `${bucket.name} is ${fill >= 100 ? "full" : "almost full"}`,
            detail: `${left} of ${bytes(bucket.quota)} left${
                s3Providers[connection.provider].enforcedQuota ? ", then uploads fail" : ""
            }`,
            action: { label: "Change limit", href: limitHref(bucket) },
        });
    }

    return items;
}
