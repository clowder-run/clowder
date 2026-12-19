import { check, Credentials } from "@distilled.cloud/clowder";
import { lazyCredentials } from "alchemy/Auth/Resolve";
import * as Data from "effect/Data";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { CLOWDER_AUTH_PROVIDER_NAME, type ClowderResolvedCredentials } from "./AuthProvider";

/**
 * What @distilled.cloud/clowder needs to call `/api/v1`: the HTTP client and credentials,
 * resolved lazily inside a lifecycle handler, since Alchemy builds provider layers before any
 * profile exists.
 */
export const fromAuthProvider = () =>
    Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.effect(
            Credentials,
            // A failed resolution or a URL that isn't http(s) dies; the engine reports it as
            // `CredentialsRequired`.
            lazyCredentials<ClowderResolvedCredentials>()(CLOWDER_AUTH_PROVIDER_NAME, (creds) => ({
                url: creds.url,
                apiKey: creds.apiKey,
            })).pipe(Effect.map((resolve) => resolve.pipe(Effect.flatMap(check), Effect.orDie))),
        ),
    );

/** A failure the provider finds itself, such as a deployment that ended `failed`. */
export class ClowderApiError extends Data.TaggedError("ClowderApiError")<{
    status: number;
    message: string;
}> {}

/**
 * `undefined` when the object is gone, so a reconcile recreates it and a delete is a no-op. Only a
 * 404 means gone: anything else, a 403 included, must fail the operation.
 */
export const orUndefined = <A, E, R>(self: Effect.Effect<A, E | { _tag: "NotFound" }, R>) =>
    self.pipe(Effect.catchTag("NotFound", () => Effect.undefined));

/**
 * The environment something belongs to: production, whose id is the project's, unless it says.
 * Optional because state saved before environments lacks it, and so do the SDK's types, though
 * the SDK passes the field through both ways.
 */
export const environmentOf = (owner: { projectId: string; environmentId?: string }) =>
    owner.environmentId ?? owner.projectId;

/** Plain strings for Alchemy's attributes: the SDK hands secret maps back `Redacted`. */
export const revealed = (
    values: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>,
): Record<string, string> =>
    Object.fromEntries(
        Object.entries(values).flatMap(([key, value]) =>
            value === undefined
                ? []
                : [[key, Redacted.isRedacted(value) ? Redacted.value(value) : value]],
        ),
    );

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
