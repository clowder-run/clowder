import { lazyCredentials } from "alchemy/Auth/Resolve";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { CLOWDER_AUTH_PROVIDER_NAME, type ClowderResolvedCredentials } from "./AuthProvider";

/** Resolved lazily, inside a lifecycle handler: Alchemy builds provider layers before any profile exists. */
export class ClowderCredentials extends Context.Service<
    ClowderCredentials,
    Effect.Effect<{ url: string; apiKey: Redacted.Redacted<string> }>
>()("ClowderCredentials") {}

export const fromAuthProvider = () =>
    Layer.effect(
        ClowderCredentials,
        // A failed resolution dies; the engine reports it as `CredentialsRequired`.
        lazyCredentials<ClowderResolvedCredentials>()(CLOWDER_AUTH_PROVIDER_NAME, (creds) => ({
            url: creds.url,
            apiKey: creds.apiKey,
        })).pipe(Effect.map(Effect.orDie)),
    );

/** The only error that means "gone": anything else, a 403 included, must fail the operation. */
export class ClowderNotFound extends Data.TaggedError("ClowderNotFound")<{
    path: string;
    message: string;
}> {}

export class ClowderApiError extends Data.TaggedError("ClowderApiError")<{
    status: number;
    message: string;
}> {}

/** A JSON request body. */
export type RequestBody = { [key: string]: Json };

type Json = string | number | boolean | null | undefined | Json[] | RequestBody;

/** Calls Clowder's versioned API, `/api/v1`, with the configured API key. */
export const request = <T>(method: string, path: string, body?: RequestBody) =>
    Effect.gen(function* () {
        const { url, apiKey } = yield* yield* ClowderCredentials;

        const target = new URL(`api/v1${path}`, url.endsWith("/") ? url : `${url}/`);

        const response = yield* Effect.tryPromise({
            try: () =>
                fetch(target, {
                    method,
                    headers: {
                        "x-api-key": Redacted.value(apiKey),
                        ...(body && { "content-type": "application/json" }),
                    },
                    body: body && JSON.stringify(body),
                }),
            catch: (cause) => new ClowderApiError({ status: 0, message: String(cause) }),
        });

        if (response.status === 404)
            return yield* new ClowderNotFound({
                path,
                // A Clowder older than /api/v1 answers every path like this, creates included.
                message: `${method} ${target}: 404. If every request fails like this, check the Clowder URL and that it serves /api/v1.`,
            });

        const text = yield* Effect.promise(() => response.text());

        if (!response.ok)
            return yield* new ClowderApiError({
                status: response.status,
                message: `${method} ${path}: ${response.status} ${text}`,
            });

        return yield* Effect.try({
            // SAFETY: /api/v1 validates every response against the schema `T` mirrors.
            try: () => JSON.parse(text) as T,
            catch: () =>
                new ClowderApiError({
                    status: response.status,
                    message: `${method} ${path}: expected JSON, got ${text.slice(0, 200)}`,
                }),
        });
    });

/** `undefined` when the object is gone, so a reconcile recreates it and a delete is a no-op. */
export const orUndefined = <A, R>(self: Effect.Effect<A, ClowderNotFound | ClowderApiError, R>) =>
    self.pipe(Effect.catchTag("ClowderNotFound", () => Effect.undefined));

/** Polls `poll` every two seconds until `done` holds, for at most `timeout`. */
export const waitUntil = <A, E, R>(
    poll: Effect.Effect<A, E, R>,
    done: (value: A) => boolean,
    timeout: Duration.Input,
) =>
    poll.pipe(
        Effect.repeat({ schedule: Schedule.spaced("2 seconds"), until: done }),
        Effect.timeout(timeout),
    );
