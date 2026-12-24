import { describe, expect, it } from "vite-plus/test";
import {
    bucketHref,
    s3Problems,
    type S3Bucket,
    type S3Connection,
} from "../../apps/web/src/lib/components/s3/s3";
import { storageTiles } from "../../apps/web/src/lib/components/s3/storage-tiles";

const GiB = 1024 ** 3;

const bucket: S3Bucket = {
    resourceId: "uploads",
    resourceName: "uploads",
    projectId: "shop",
    projectName: "Shop",
    environmentId: "shop",
    name: "shop-uploads",
    status: "ready",
    managed: true,
    error: null,
    usage: { size: 40 * GiB, objects: 12, measuredAt: "2026-12-24T09:30:00.000Z" },
    quota: null,
    backupCluster: null,
    readable: true,
};

const connection: S3Connection = {
    id: "connection",
    name: "Homelab",
    provider: "rustfs",
    endpoint: "https://s3.acme.dev",
    region: "us-east-1",
    forcePathStyle: true,
    accountId: null,
    bucket: null,
    version: 1,
    lastTestedAt: new Date(0),
    lastTestStatus: "success",
    lastTestError: null,
    updatedAt: new Date(0),
    buckets: [bucket],
};

const problems = (changes: Partial<S3Connection>) =>
    s3Problems({ ...connection, ...changes }, "?edit", ({ resourceId }) => `?limit=${resourceId}`);

describe("problems", () => {
    it("has none while everything works", () => {
        expect(problems({ buckets: [bucket, { ...bucket, quota: 100 * GiB }] })).toEqual([]);
    });

    it("lists a failed test and failed buckets, each with what fixes it", () => {
        expect(
            problems({
                lastTestStatus: "failure",
                lastTestError: "The access key doesn't exist.",
                buckets: [{ ...bucket, status: "failed", error: "Access denied" }],
            }),
        ).toEqual([
            {
                level: "error",
                title: "The last test failed",
                detail: "The access key doesn't exist.",
                action: { label: "Edit", href: "?edit" },
            },
            {
                level: "error",
                title: "shop-uploads failed",
                detail: "Access denied",
                action: { label: "Open", href: bucketHref(bucket) },
            },
        ]);
    });

    it("warns before a limit stops uploads, where the provider enforces it", () => {
        const buckets = [
            { ...bucket, quota: 44 * GiB },
            { ...bucket, name: "shop-media", quota: 30 * GiB },
        ];

        expect(problems({ buckets }).map(({ title, detail }) => `${title}: ${detail}`)).toEqual([
            "shop-uploads is almost full: 4 GiB of 44 GiB left, then uploads fail",
            "shop-media is full: 0 B of 30 GiB left, then uploads fail",
        ]);
        expect(problems({ buckets, provider: "r2" })[0]).toMatchObject({
            detail: "4 GiB of 44 GiB left",
            action: { label: "Change limit", href: "?limit=uploads" },
        });
    });
});

it("offers no way to a bucket the viewer can't see", () => {
    const [failed] = problems({ buckets: [{ ...bucket, status: "failed", readable: false }] });

    expect(failed).toMatchObject({ title: "shop-uploads failed", action: undefined });
});

it("opens a bucket of backups at its cluster, since its own project is hidden", () => {
    expect(bucketHref({ ...bucket, backupCluster: { id: "prod", name: "production" } })).toBe(
        "/clusters/prod?tab=backups",
    );
});

it("fills the box with tiles as large as what they stand for", () => {
    const [width, height] = [270, 220];
    const sizes = [21, 412, 0, 187, 58, 96];

    const tiles = storageTiles(
        sizes.map((size) => ({ size })),
        width,
        height,
    );

    const perByte = (width * height) / sizes.reduce((sum, size) => sum + size);

    expect(tiles.map(({ item }) => item.size)).toEqual([412, 187, 96, 58, 21]);

    for (const [index, tile] of tiles.entries()) {
        expect(tile.width * tile.height).toBeCloseTo(tile.item.size * perByte);
        expect(tile.x + tile.width).toBeLessThanOrEqual(width + 1e-6);
        expect(tile.y + tile.height).toBeLessThanOrEqual(height + 1e-6);

        const overlaps = tiles
            .slice(index + 1)
            .some(
                (other) =>
                    tile.x < other.x + other.width - 1e-6 &&
                    other.x < tile.x + tile.width - 1e-6 &&
                    tile.y < other.y + other.height - 1e-6 &&
                    other.y < tile.y + tile.height - 1e-6,
            );

        expect(overlaps).toBe(false);
    }

    expect(storageTiles([{ size: 1 }], 0, height)).toEqual([]);
});
