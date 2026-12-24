import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { setS3ConnectionTest } from "@clowder/db/buckets";
import {
    backupBuckets,
    clusters,
    projects,
    resources,
    s3Buckets,
    s3Connections,
} from "@clowder/db/schema/index";
import {
    hasS3ConnectionSecrets,
    resolveS3Connection,
    s3ConnectionInput,
    s3FailureMessage,
    testS3Connection,
    type S3ConnectionInput,
} from "@clowder/s3";
import { queueS3ConnectionTest } from "@clowder/workflows/runtime";
import { and, asc, count, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { audit } from "../audit";
import { organizationProcedure } from "..";
import { accessFor, allowedEnvironmentColumns, hasScope, scope, type Access } from "../scopes";

const id = v.pipe(v.string(), v.uuid());

const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100));

const version = v.pipe(v.number(), v.integer(), v.minValue(1));

type Connection = typeof s3Connections.$inferSelect;

function publicConnection(connection: Connection) {
    return {
        id: connection.id,
        name: connection.name,
        provider: connection.provider,
        endpoint: connection.endpoint,
        region: connection.region,
        forcePathStyle: connection.forcePathStyle,
        accountId: connection.providerAccountId,
        bucket: connection.bucket,
        version: connection.version,
        lastTestedAt: connection.lastTestedAt,
        lastTestStatus: connection.lastTestStatus,
        lastTestError: connection.lastTestError,
        updatedAt: connection.updatedAt,
    };
}

async function getConnection(db: Database, organizationId: string, connectionId: string) {
    const [connection] = await db
        .select()
        .from(s3Connections)
        .where(
            and(
                eq(s3Connections.id, connectionId),
                eq(s3Connections.organizationId, organizationId),
            ),
        )
        .limit(1);

    if (!connection) throw new ORPCError("NOT_FOUND", { message: "S3 connection not found." });

    return connection;
}

/**
 * Whether the caller may see how a bucket is doing: one that keeps backups belongs to its cluster,
 * any other to its project. For queries that join `resources` and `backupBuckets`.
 */
function readableBucket({ grants }: Access) {
    return or(
        and(
            isNull(backupBuckets.resourceId),
            allowedEnvironmentColumns(
                accessFor(grants, { domain: "buckets", action: "read" }),
                resources.projectId,
                resources.environmentId,
            ),
        ),
        hasScope(grants, { domain: "clusters", action: "read" })
            ? isNotNull(backupBuckets.resourceId)
            : undefined,
    );
}

function conflict() {
    return new ORPCError("CONFLICT", {
        message: "This connection changed. Reload before continuing.",
    });
}

// Stored secrets may only be reused against the same provider account, never redirected elsewhere.
function sameTarget(saved: Connection, input: S3ConnectionInput) {
    if (saved.provider !== input.provider) return false;

    if (input.provider === "r2") return saved.providerAccountId === input.accountId;

    if (input.provider === "hippius") return true;

    return saved.endpoint === input.endpoint;
}

// Columns for a draft: freshly resolved when secrets were entered, otherwise the saved ones.
async function draftColumns(
    input: S3ConnectionInput,
    organizationId: string,
    connectionId: string,
    saved: Connection | null,
) {
    if (hasS3ConnectionSecrets(input)) {
        try {
            return await resolveS3Connection(input, organizationId, connectionId);
        } catch (error) {
            throw new ORPCError("BAD_REQUEST", {
                message: s3FailureMessage(
                    error instanceof Error ? error : new Error("Unable to verify credentials."),
                ),
            });
        }
    }

    if (!saved || !sameTarget(saved, input))
        throw new ORPCError("BAD_REQUEST", {
            message: "Re-enter the credentials when changing the provider account or endpoint.",
        });

    return {
        provider: saved.provider,
        endpoint: saved.endpoint,
        region: input.provider === "generic" ? input.region : saved.region,
        forcePathStyle: input.provider === "generic" ? input.forcePathStyle : saved.forcePathStyle,
        encryptedCredentials: saved.encryptedCredentials,
        providerAccountId: saved.providerAccountId,
        encryptedApiToken: saved.encryptedApiToken,
        bucket: input.provider === "generic" ? (input.bucket ?? null) : null,
    };
}

export const s3Router = {
    list: organizationProcedure
        .meta(scope("s3_connections", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const size = sql`(${s3Buckets.metadata}->>'size')::numeric`;

            const rows = await db
                .select({
                    connection: s3Connections,
                    buckets: count(s3Buckets.resourceId),
                    // Measured every hour; a bucket that wasn't yet counts as empty.
                    storedBytes:
                        sql`coalesce(sum(${size}) filter (where ${readableBucket(access)}), 0)`.mapWith(
                            Number,
                        ),
                })
                .from(s3Connections)
                .leftJoin(s3Buckets, eq(s3Buckets.connectionId, s3Connections.id))
                .leftJoin(resources, eq(resources.id, s3Buckets.resourceId))
                .leftJoin(backupBuckets, eq(backupBuckets.resourceId, s3Buckets.resourceId))
                .where(eq(s3Connections.organizationId, organizationId))
                .groupBy(s3Connections.id)
                .orderBy(asc(s3Connections.name));

            return rows.map((row) => ({
                ...publicConnection(row.connection),
                buckets: row.buckets,
                storedBytes: row.storedBytes,
            }));
        }),
    get: organizationProcedure
        .meta(scope("s3_connections", "read"))
        .input(v.object({ connectionId: id }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const connection = await getConnection(db, organizationId, input.connectionId);

            const buckets = await db
                .select({
                    resourceId: s3Buckets.resourceId,
                    name: s3Buckets.name,
                    managed: s3Buckets.managed,
                    status: s3Buckets.status,
                    error: s3Buckets.error,
                    usage: s3Buckets.metadata,
                    quota: s3Buckets.quota,
                    resourceName: resources.name,
                    projectId: projects.id,
                    projectName: projects.name,
                    environmentId: resources.environmentId,
                    // The cluster whose backups it keeps; its project is one nobody sees.
                    backupCluster: { id: clusters.id, name: clusters.name },
                    readable: sql<boolean>`${readableBucket(access)}`,
                })
                .from(s3Buckets)
                .innerJoin(resources, eq(s3Buckets.resourceId, resources.id))
                .innerJoin(projects, eq(resources.projectId, projects.id))
                .leftJoin(backupBuckets, eq(backupBuckets.resourceId, s3Buckets.resourceId))
                .leftJoin(clusters, eq(clusters.id, backupBuckets.clusterId))
                .where(eq(s3Buckets.connectionId, connection.id))
                .orderBy(asc(s3Buckets.name));

            return {
                ...publicConnection(connection),
                buckets: buckets.map((bucket) =>
                    bucket.readable
                        ? bucket
                        : { ...bucket, error: null, usage: null, quota: null, backupCluster: null },
                ),
            };
        }),
    create: organizationProcedure
        .meta(scope("s3_connections", "write"))
        .meta(audit("s3_connection.create", "s3_connection"))
        .input(v.object({ name, connection: s3ConnectionInput }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const connectionId = randomUUID();

            if (!hasS3ConnectionSecrets(input.connection))
                throw new ORPCError("BAD_REQUEST", { message: "Enter the credentials." });

            const columns = await draftColumns(
                input.connection,
                organizationId,
                connectionId,
                null,
            );

            const [connection] = await db
                .insert(s3Connections)
                .values({ ...columns, id: connectionId, organizationId, name: input.name })
                .onConflictDoNothing()
                .returning();

            if (!connection)
                throw new ORPCError("CONFLICT", {
                    message: "A connection with this name already exists.",
                });

            await queueS3ConnectionTest(connection.id);

            return publicConnection(connection);
        }),
    update: organizationProcedure
        .meta(scope("s3_connections", "write"))
        .meta(audit("s3_connection.update", "s3_connection"))
        .input(v.object({ connectionId: id, version, name, connection: s3ConnectionInput }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const saved = await getConnection(db, organizationId, input.connectionId);

            if (saved.version !== input.version) throw conflict();

            if (saved.provider !== input.connection.provider)
                throw new ORPCError("BAD_REQUEST", {
                    message: "A connection's provider cannot be changed.",
                });

            const columns = await draftColumns(input.connection, organizationId, saved.id, saved);

            const updated = await db.transaction(async (tx) => {
                // Lock the connection row so concurrent bucket creates serialize against scope changes.
                const [locked] = await tx
                    .select({ id: s3Connections.id, version: s3Connections.version })
                    .from(s3Connections)
                    .where(
                        and(
                            eq(s3Connections.id, saved.id),
                            eq(s3Connections.organizationId, organizationId),
                            eq(s3Connections.version, input.version),
                        ),
                    )
                    .for("update");

                if (!locked) throw conflict();

                if (columns.bucket) {
                    const [incompatible] = await tx
                        .select({
                            resourceId: s3Buckets.resourceId,
                            managed: s3Buckets.managed,
                            name: s3Buckets.name,
                        })
                        .from(s3Buckets)
                        .where(
                            and(
                                eq(s3Buckets.connectionId, saved.id),
                                or(ne(s3Buckets.name, columns.bucket), eq(s3Buckets.managed, true)),
                            ),
                        )
                        .limit(1);

                    if (incompatible)
                        throw new ORPCError("CONFLICT", {
                            message:
                                incompatible.name !== columns.bucket
                                    ? "This connection already has buckets with a different name."
                                    : "This connection has a managed bucket. Remove it before scoping the connection to an existing bucket.",
                        });
                }

                const [duplicate] = await tx
                    .select({ id: s3Connections.id })
                    .from(s3Connections)
                    .where(
                        and(
                            eq(s3Connections.organizationId, organizationId),
                            eq(s3Connections.name, input.name),
                        ),
                    );

                if (duplicate && duplicate.id !== saved.id)
                    throw new ORPCError("CONFLICT", {
                        message: "A connection with this name already exists.",
                    });

                const [row] = await tx
                    .update(s3Connections)
                    .set({
                        ...columns,
                        name: input.name,
                        lastTestedAt: null,
                        lastTestStatus: null,
                        lastTestError: null,
                        version: locked.version + 1,
                    })
                    .where(
                        and(
                            eq(s3Connections.id, locked.id),
                            eq(s3Connections.organizationId, organizationId),
                            eq(s3Connections.version, input.version),
                        ),
                    )
                    .returning();

                if (!row) throw conflict();

                return row;
            });

            await queueS3ConnectionTest(updated.id);

            return publicConnection(updated);
        }),
    remove: organizationProcedure
        .meta(scope("s3_connections", "write"))
        .meta(audit("s3_connection.delete", "s3_connection"))
        .input(v.object({ connectionId: id, version }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            await getConnection(db, organizationId, input.connectionId);

            const [buckets] = await db
                .select({ total: count() })
                .from(s3Buckets)
                .where(eq(s3Buckets.connectionId, input.connectionId));

            // Its credentials are needed to revoke the keys of buckets provisioned from it.
            if (buckets?.total)
                throw new ORPCError("CONFLICT", {
                    message: "Delete the buckets provisioned from this connection first.",
                });

            const deleted = await db
                .delete(s3Connections)
                .where(
                    and(
                        eq(s3Connections.id, input.connectionId),
                        eq(s3Connections.organizationId, organizationId),
                        eq(s3Connections.version, input.version),
                    ),
                )
                .returning({ id: s3Connections.id });

            if (!deleted.length) throw conflict();

            return { success: true };
        }),
    test: organizationProcedure
        .meta(scope("s3_connections", "read"))
        .input(
            v.object({
                connection: s3ConnectionInput,
                connectionId: v.optional(id),
                version: v.optional(version),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const saved = input.connectionId
                ? await getConnection(db, organizationId, input.connectionId)
                : null;

            if (saved && input.version !== saved.version) throw conflict();

            const connectionId = saved?.id ?? randomUUID();

            const columns = await draftColumns(
                input.connection,
                organizationId,
                connectionId,
                saved,
            );

            let error: string | null = null;

            try {
                await testS3Connection({ ...columns, id: connectionId, organizationId });
            } catch (cause) {
                error = s3FailureMessage(
                    cause instanceof Error ? cause : new Error("Unable to reach S3."),
                );
            }

            // A draft test must never become the saved connection's health result.
            if (
                saved &&
                columns.encryptedCredentials === saved.encryptedCredentials &&
                columns.region === saved.region &&
                columns.forcePathStyle === saved.forcePathStyle &&
                columns.bucket === saved.bucket
            ) {
                await setS3ConnectionTest(db, saved, error);
            }

            return {
                success: !error,
                message:
                    error ??
                    (columns.bucket
                        ? `Connected. The credentials can access bucket "${columns.bucket}".`
                        : "Connected. The credentials can list buckets."),
            };
        }),
};
