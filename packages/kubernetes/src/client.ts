import { pinnedAgent } from "@clowder/config/pinned-agent";
import { fetch, Headers, WebSocket } from "undici";
import * as v from "valibot";

/** How Clowder reaches a cluster: its API server, the CA that signed it, and a ServiceAccount token. */
export type KubernetesCredentials = {
    server: string;
    token: string;
    /** PEM CA bundle for the API server; null trusts public CAs. */
    certificate: string | null;
};

/** A failed API request, with the API server's own message when it sent a `Status`. */
export class KubernetesApiError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

const statusSchema = v.object({ message: v.string() });

export type RequestOptions = {
    body?: string;
    contentType?: string;
    /** Sent on to what the API server proxies to; it keeps `authorization` for itself. */
    headers?: Record<string, string>;
    signal?: AbortSignal;
};

/**
 * A client for one cluster's API server. Construction does no I/O, so build one per job or request.
 * Server-side only: the token is a credential for the whole cluster.
 */
export function kubernetesClient(credentials: KubernetesCredentials) {
    const server = new URL(credentials.server);

    if (server.protocol !== "https:") throw new TypeError("The API server must use https.");

    const base = server.href.replace(/\/+$/u, "");

    async function request(method: string, path: string, options: RequestOptions = {}) {
        const headers = new Headers({
            ...options.headers,
            accept: "application/json",
            authorization: `Bearer ${credentials.token}`,
        });

        if (options.contentType) headers.set("content-type", options.contentType);

        let response: Awaited<ReturnType<typeof fetch>>;

        try {
            response = await fetch(`${base}${path}`, {
                method,
                headers,
                body: options.body,
                signal: options.signal,
                dispatcher: credentials.certificate
                    ? pinnedAgent(credentials.certificate)
                    : undefined,
            });
        } catch (error) {
            // undici reports every network failure as "fetch failed"; its cause says which.
            if (options.signal?.aborted || !(error instanceof TypeError)) throw error;

            throw new KubernetesApiError(
                0,
                `Can't reach the API server at ${server.host}: ${connectionFailure(error.cause)}.`,
            );
        }

        if (response.ok) return response;

        const parsed = v.safeParse(statusSchema, safeJson(await response.text()));

        throw new KubernetesApiError(
            response.status,
            parsed.success ? parsed.output.message : `${response.status} ${response.statusText}`,
        );
    }

    return {
        request,
        /** Opens a websocket to `path`, such as a pod's `exec`, offering `protocols`. */
        websocket(path: string, protocols: string[]) {
            return new WebSocket(`${base}${path}`.replace(/^https:/u, "wss:"), {
                protocols,
                headers: { authorization: `Bearer ${credentials.token}` },
                dispatcher: credentials.certificate
                    ? pinnedAgent(credentials.certificate)
                    : undefined,
            });
        },
        /** Sends a request whose response body isn't needed. */
        async send(method: string, path: string, options?: RequestOptions) {
            const response = await request(method, path, options);

            // Unread bodies keep their connection busy until garbage collection.
            await response.body?.cancel();
        },
        /** Sends a request and parses its JSON body with `schema`. */
        async json<TSchema extends v.GenericSchema>(
            schema: TSchema,
            method: string,
            path: string,
            options?: RequestOptions,
        ): Promise<v.InferOutput<TSchema>> {
            const response = await request(method, path, options);

            return v.parse(schema, await response.json());
        },
    };
}

export type KubernetesClient = ReturnType<typeof kubernetesClient>;

const connectionFailures = new Map([
    ["ECONNREFUSED", "nothing is listening there"],
    ["ECONNRESET", "the connection was reset"],
    ["EHOSTUNREACH", "no route to that address"],
    ["ENETUNREACH", "no route to that network"],
    ["ENOTFOUND", "the name doesn't resolve"],
    ["ETIMEDOUT", "the connection timed out"],
    ["UND_ERR_CONNECT_TIMEOUT", "the connection timed out"],
]);

/** Why a connection failed, from the error undici puts behind "fetch failed". */
function connectionFailure(cause: Error["cause"]) {
    if (!(cause instanceof Error)) return "the connection failed";

    const code = "code" in cause ? String(cause.code) : "";

    return connectionFailures.get(code) ?? cause.message;
}

function safeJson(text: string) {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}
