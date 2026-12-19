import { randomUUID } from "node:crypto";
import { Agent } from "node:https";
import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import * as Test from "@alchemy.run/test/Vitest";
import * as Clowder from "@clowder-run/alchemy";
import { clusters, projects, s3Buckets, s3Connections } from "@clowder/db/schema/index";
import type { S3Credentials } from "@clowder/s3";
import * as s3Client from "@clowder/s3/client";
import { reconcileBucket } from "@clowder/workflows/reconcile-bucket";
import { markBucketFailed } from "@clowder/db/buckets";
import * as runtime from "@clowder/workflows/runtime";
import { eq, inArray } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { generate } from "selfsigned";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, expect, vi } from "vite-plus/test";
import { serveClowderApi } from "../clowder-api";

/*
 * S3 connections and buckets through the Alchemy provider, provisioned for real on a RustFS
 * server. The ReconcileBucket job runs as soon as the API queues it, as the worker would.
 */

const root: S3Credentials = { accessKey: "stoat-root", secretKey: "stoat-root-secret-key" };

let api: Awaited<ReturnType<typeof serveClowderApi>>;

let container: StartedTestContainer;

let endpoint: string;

let agent: Agent;

const projectId = randomUUID();

function client() {
    return new S3Client({
        endpoint,
        region: "us-east-1",
        forcePathStyle: true,
        credentials: { accessKeyId: root.accessKey, secretAccessKey: root.secretKey },
        maxAttempts: 1,
        requestHandler: { httpsAgent: agent },
    });
}

const bucketExists = (bucket: string) =>
    Effect.promise(async () => {
        const s3 = client();

        try {
            await s3.send(new HeadBucketCommand({ Bucket: bucket }));

            return true;
        } catch (error) {
            if (error instanceof Error && error.name === "NotFound") return false;

            throw error;
        } finally {
            s3.destroy();
        }
    });

beforeAll(async () => {
    vi.stubEnv("APP_SECRET", "rustfs-integration-test-secret-at-least-32-bytes");

    const pems = await generate([{ name: "commonName", value: "localhost" }], {
        keySize: 2048,
        extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: "localhost" }] }],
    });

    container = await new GenericContainer("rustfs/rustfs:1.0.1")
        .withEnvironment({
            RUSTFS_ACCESS_KEY: root.accessKey,
            RUSTFS_SECRET_KEY: root.secretKey,
            RUSTFS_TLS_PATH: "/certs",
        })
        .withCopyContentToContainer([
            { content: pems.cert, target: "/certs/rustfs_cert.pem", mode: 0o644 },
            { content: pems.private, target: "/certs/rustfs_key.pem", mode: 0o644 },
        ])
        .withExposedPorts(9000)
        .withWaitStrategy(Wait.forHttp("/health", 9000).usingTls().allowInsecure())
        .start();

    // `localhost` rather than an IP: the endpoint policy refuses loopback literals.
    endpoint = `https://localhost:${container.getMappedPort(9000)}`;
    // The production agent only reaches public addresses; this one trusts just the test certificate.
    agent = new Agent({ ca: pems.cert });

    vi.spyOn(s3Client, "guardedHttpsAgent").mockReturnValue(agent);
    vi.spyOn(s3Client, "createS3Client").mockImplementation(
        (target) =>
            new S3Client({
                endpoint,
                region: "us-east-1",
                forcePathStyle: true,
                credentials: {
                    accessKeyId: target.credentials.accessKey,
                    secretAccessKey: target.credentials.secretKey,
                },
                maxAttempts: 1,
                requestHandler: { httpsAgent: agent },
            }),
    );
    // Like the worker: run the job, and record a final failure the way its failure hook does.
    vi.spyOn(runtime, "queueBucketReconcile").mockImplementation(
        async (resourceId, requestedAt) => {
            void reconcileBucket(
                api.db,
                resourceId,
                requestedAt.toISOString(),
                AbortSignal.timeout(60_000),
            ).catch((error: Error) =>
                markBucketFailed(api.db, resourceId, requestedAt, s3Client.s3FailureMessage(error)),
            );
        },
    );

    api = await serveClowderApi("alchemy_rustfs");

    const clusterId = randomUUID();

    await api.db.insert(clusters).values({
        id: clusterId,
        name: "Cluster",
        sidecarUrl: "http://sidecar.test",
        sidecarToken: "secret",
        organizationId: api.organizationId,
    });
    await api.db.insert(projects).values({ id: projectId, name: "Project", clusterId });
}, 120_000);

afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    agent?.destroy();
    await api?.stop();
    await container?.stop();
});

const { test } = Test.make({ providers: Clowder.providers() });

type StorageOptions = {
    connectionName?: string;
    secretKey?: string;
    bucket?: string;
    name?: string;
    quota?: number;
    staging?: boolean;
};

const storage = (options: StorageOptions = {}) =>
    Effect.gen(function* () {
        const connection = yield* Clowder.S3Connection("rustfs", {
            name: options.connectionName ?? "RustFS",
            connection: {
                provider: "rustfs",
                endpoint,
                accessKey: Redacted.make(root.accessKey),
                secretKey: Redacted.make(options.secretKey ?? root.secretKey),
            },
        });

        const environment = options.staging
            ? yield* Clowder.Environment("staging", { projectId, name: "staging" })
            : undefined;

        const uploads = yield* Clowder.Bucket("uploads", {
            projectId,
            environmentId: environment?.environmentId,
            connectionId: connection.connectionId,
            name: options.name ?? "Uploads",
            bucket: options.bucket ?? "alchemy-uploads",
            quota: options.quota,
        });

        return { connection, environment, uploads };
    });

const connectionRow = (id: string) =>
    Effect.promise(async () => {
        const [row] = await api.db.select().from(s3Connections).where(eq(s3Connections.id, id));

        return row;
    });

test.provider(
    "provisions a bucket on its connection, sets and clears its quota, and destroys both",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(storage());

            expect(created.connection).toMatchObject({
                name: "RustFS",
                provider: "rustfs",
                endpoint,
                forcePathStyle: true,
            });
            expect(created.uploads).toMatchObject({
                projectId,
                // Production, whose id is the project's.
                environmentId: projectId,
                connectionId: created.connection.connectionId,
                bucket: "alchemy-uploads",
                endpoint,
                quota: null,
            });
            expect(yield* bucketExists("alchemy-uploads")).toBe(true);

            // The API keeps secrets write-only and encrypted.
            const row = yield* connectionRow(created.connection.connectionId);

            expect(JSON.stringify(row)).not.toContain(root.secretKey);

            const limited = yield* stack.deploy(storage({ quota: 1_000_000 }));

            expect(limited.uploads).toMatchObject({
                bucketId: created.uploads.bucketId,
                quota: 1_000_000,
            });

            const unlimited = yield* stack.deploy(storage());

            expect(unlimited.uploads.quota).toBeNull();

            yield* stack.destroy();

            // The bucket goes first, then the connection it was provisioned from.
            expect(yield* bucketExists("alchemy-uploads")).toBe(false);
            expect(yield* connectionRow(created.connection.connectionId)).toBeUndefined();
        }),
    { timeout: 120_000 },
);

test.provider(
    "provisions a bucket in an environment, and destroys it before the environment",
    (stack) =>
        Effect.gen(function* () {
            const { environment, uploads } = yield* stack.deploy(
                storage({ staging: true, bucket: "alchemy-staging" }),
            );

            expect(environment).toMatchObject({ name: "staging" });
            expect(uploads.environmentId).toBe(environment?.environmentId);

            yield* stack.destroy();

            expect(yield* bucketExists("alchemy-staging")).toBe(false);
        }),
    { timeout: 120_000 },
);

test.provider(
    "renames a connection in place, and sends a changed secret",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(storage());
            const renamed = yield* stack.deploy(storage({ connectionName: "Storage" }));

            expect(renamed.connection).toMatchObject({
                connectionId: created.connection.connectionId,
                name: "Storage",
            });

            // Secrets are write-only, so a changed one is sent whenever the connection is applied.
            const sealed = (yield* connectionRow(created.connection.connectionId))
                ?.encryptedCredentials;

            yield* stack.deploy(
                storage({ connectionName: "Storage", secretKey: "rotated-secret-key-1234" }),
            );

            expect(
                (yield* connectionRow(created.connection.connectionId))?.encryptedCredentials,
            ).not.toBe(sealed);

            // Back to the key RustFS accepts, so destroy can delete the bucket with it.
            yield* stack.deploy(storage({ connectionName: "Storage" }));

            yield* stack.destroy();
        }),
    { timeout: 120_000 },
);

test.provider(
    "a new bucket name replaces the bucket, and a new display name changes nothing",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(storage({ bucket: "alchemy-first" }));

            const renamed = yield* stack.deploy(
                storage({ bucket: "alchemy-first", name: "Renamed" }),
            );

            expect(renamed.uploads.bucketId).toBe(created.uploads.bucketId);

            const replaced = yield* stack.deploy(storage({ bucket: "alchemy-second" }));

            expect(replaced.uploads.bucketId).not.toBe(created.uploads.bucketId);
            expect(yield* bucketExists("alchemy-second")).toBe(true);
            expect(yield* bucketExists("alchemy-first")).toBe(false);

            const rows = yield* Effect.promise(() =>
                api.db
                    .select({ bucket: s3Buckets.name })
                    .from(s3Buckets)
                    .where(inArray(s3Buckets.name, ["alchemy-first", "alchemy-second"])),
            );

            expect(rows).toEqual([{ bucket: "alchemy-second" }]);

            yield* stack.destroy();
        }),
    { timeout: 120_000 },
);

test.provider(
    "a bucket its provider refuses to delete fails the destroy with why, and destroy works once the secret is fixed",
    (stack) =>
        Effect.gen(function* () {
            yield* stack.deploy(storage({ bucket: "alchemy-stuck" }));
            yield* stack.deploy(
                storage({ bucket: "alchemy-stuck", secretKey: "wrong-secret-key-1234" }),
            );

            const error = yield* stack.destroy().pipe(Effect.flip);

            expect(String(error)).toContain("Deleting bucket alchemy-stuck failed");
            expect(yield* bucketExists("alchemy-stuck")).toBe(true);

            // Fixing the secret can't revive the failed bucket through /api/v1, so the apply says so…
            const failed = yield* stack
                .deploy(storage({ bucket: "alchemy-stuck" }))
                .pipe(Effect.flip);

            expect(String(failed)).toContain("is failed");

            // …but it did save the right secret, so deleting it again works.
            yield* stack.destroy();

            expect(yield* bucketExists("alchemy-stuck")).toBe(false);
        }),
    { timeout: 120_000 },
);

// Last in the file: what it leaves behind stays until the database is dropped.
test.provider(
    "a bucket that fails to provision fails the apply with why, and on bad credentials can't be rolled back",
    (stack) =>
        Effect.gen(function* () {
            const error = yield* stack
                .deploy(storage({ bucket: "alchemy-denied", secretKey: "wrong-secret-key-1234" }))
                .pipe(Effect.flip);

            expect(String(error)).toContain("The credentials do not permit this operation");
            expect(yield* bucketExists("alchemy-denied")).toBe(false);

            // The rollback asked to delete it, but deleting needs the same credentials.
            const rows = yield* Effect.promise(() =>
                api.db.select().from(s3Buckets).where(eq(s3Buckets.name, "alchemy-denied")),
            );

            expect(rows).toEqual([expect.objectContaining({ status: "failed" })]);

            // So the connection it came from can't go yet, and destroy says why.
            const blocked = yield* stack.destroy().pipe(Effect.flip);

            expect(String(blocked)).toContain(
                "Delete the buckets provisioned from this connection first.",
            );
        }),
    { timeout: 120_000 },
);
