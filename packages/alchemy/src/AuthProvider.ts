import { getEnvRedactedRequired, getEnvRequired } from "alchemy/Auth/Env";
import {
    makeStoredAuthProvider,
    storedSecret,
    storedValueText,
} from "alchemy/Auth/StoredAuthProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export const CLOWDER_AUTH_PROVIDER_NAME = "Clowder";

export type ClowderResolvedCredentials = {
    type: "apiKey";
    url: string;
    apiKey: Redacted.Redacted<string>;
    source: { type: "stored" | "env" };
};

const clowderAuth = makeStoredAuthProvider<ClowderResolvedCredentials>({
    provider: CLOWDER_AUTH_PROVIDER_NAME,
    fields: [
        {
            name: "url",
            label: "Clowder URL",
            validate: (value) =>
                URL.canParse(value)
                    ? undefined
                    : "Expected a URL, like https://clowder.example.com",
        },
        { name: "apiKey", label: "Clowder API key", secret: true },
    ],
    toResolved: (values) => ({
        type: "apiKey",
        url: storedValueText(values.url) ?? "",
        apiKey: storedSecret(values.apiKey) ?? Redacted.make(""),
        source: { type: "stored" },
    }),
    readEnvironment: Effect.all({
        url: getEnvRequired("CLOWDER_URL"),
        apiKey: getEnvRedactedRequired("CLOWDER_API_KEY"),
    }).pipe(
        Effect.map(({ url, apiKey }) => ({
            type: "apiKey" as const,
            url,
            apiKey,
            source: { type: "env" as const },
        })),
    ),
    environment: [
        { name: "CLOWDER_URL", required: true, description: "Your Clowder dashboard's URL." },
        {
            name: "CLOWDER_API_KEY",
            required: true,
            secret: true,
            description: "An API key from Settings → API keys.",
        },
    ],
});

/** Registers the Clowder auth provider, so `alchemy profile edit --add Clowder` can store a key. */
export const ClowderAuth = clowderAuth.layer;
