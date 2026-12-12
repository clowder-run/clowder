import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { orUndefined, request } from "./Client";

type Secret = Redacted.Redacted<string>;

/** Where buckets are provisioned. Secrets are `Redacted`, so Alchemy encrypts them in its state. */
export type S3ConnectionSettings =
    | {
          provider: "generic";
          endpoint: string;
          region: string;
          forcePathStyle: boolean;
          accessKey: Secret;
          secretKey: Secret;
      }
    | { provider: "rustfs"; endpoint: string; accessKey: Secret; secretKey: Secret }
    | { provider: "r2"; accountId: string; apiToken: Secret };

export interface S3ConnectionProps {
    name: string;
    connection: S3ConnectionSettings;
}

export interface S3ConnectionAttributes {
    connectionId: string;
    name: string;
    provider: S3ConnectionSettings["provider"];
    endpoint: string;
    region: string;
    forcePathStyle: boolean;
    accountId: string | null;
    updatedAt: string;
}

type ApiS3Connection = Omit<S3ConnectionAttributes, "connectionId"> & { id: string };

/**
 * An S3 connection that Clowder provisions buckets from. Deleting it fails while buckets
 * provisioned from it remain.
 *
 * ```typescript
 * const storage = yield* Clowder.S3Connection("r2", {
 *     name: "R2",
 *     connection: { provider: "r2", accountId: "…", apiToken: Redacted.make(token) },
 * });
 * ```
 */
export type S3Connection = Resource<
    "Clowder.S3Connection",
    S3ConnectionProps,
    S3ConnectionAttributes
>;

export const S3Connection = Resource<S3Connection>("Clowder.S3Connection");

const attributes = ({ id, ...connection }: ApiS3Connection): S3ConnectionAttributes => ({
    connectionId: id,
    ...connection,
});

const reveal = (connection: S3ConnectionSettings) =>
    Object.fromEntries(
        Object.entries(connection).map(([key, value]) => [
            key,
            Redacted.isRedacted(value) ? Redacted.value(value) : value,
        ]),
    );

const get = (connectionId: string) =>
    request<ApiS3Connection>("GET", `/s3-connections/${connectionId}`).pipe(orUndefined);

export const S3ConnectionProvider = () =>
    Provider.succeed(
        S3Connection,
        S3Connection.Provider.of({
            stables: ["connectionId"],
            // The API refuses to change a connection's provider.
            diff: ({ news, output }) =>
                Effect.sync(() =>
                    isResolved(news) && output && news.connection.provider !== output.provider
                        ? ({ action: "replace" } as const)
                        : undefined,
                ),
            reconcile: Effect.fn(function* ({ news, output }) {
                const observed = output && (yield* get(output.connectionId));
                const body = { name: news.name, connection: reveal(news.connection) };

                if (!observed)
                    return attributes(
                        yield* request<ApiS3Connection>("POST", "/s3-connections", body),
                    );

                // Secrets are write-only, so there is nothing to compare them with: send it all.
                return attributes(
                    yield* request<ApiS3Connection>("PUT", `/s3-connections/${observed.id}`, body),
                );
            }),
            delete: Effect.fn(function* ({ output }) {
                yield* request("DELETE", `/s3-connections/${output.connectionId}`).pipe(
                    orUndefined,
                );
            }),
            read: Effect.fn(function* ({ output }) {
                if (!output?.connectionId) return undefined;
                const connection = yield* get(output.connectionId);

                return connection && attributes(connection);
            }),
            list: Effect.fn(function* () {
                const connections = yield* request<ApiS3Connection[]>("GET", "/s3-connections");

                return connections.map(attributes);
            }),
        }),
    );
