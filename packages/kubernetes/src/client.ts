import { connectionFailure, pinnedAgent, streamingAgent } from "@clowder/config/pinned-agent";
import { createHash } from "node:crypto";
import { fetch, Headers, WebSocket } from "undici";
import * as v from "valibot";

// Default per-request timeout for non-streaming Kubernetes API calls.
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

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
    /** Long-lived stream (watch, follow=true logs): skips default timeout and uses `bodyTimeout: 0`. */
    streaming?: boolean;
};

/**
 * A client for one cluster's API server. Construction does no I/O, so build one per job or request.
 * Server-side only: the token is a credential for the whole cluster.
 */
export function kubernetesClient(credentials: KubernetesCredentials) {
    const server = new URL(credentials.server);

    if (server.protocol !== "https:") throw new TypeError("The API server must use https.");

    if (server.username || server.password || server.search || server.hash)
        throw new TypeError("The API server URL can't include credentials, a query or a fragment.");

    const base = server.href.replace(/\/+$/u, "");
    // Identifies this cluster + token pair for per-cluster caches without exposing the token.
    const cacheKey = `${base}\0${createHash("sha256").update(credentials.token).digest("hex").slice(0, 16)}`;

    async function request(method: string, path: string, options: RequestOptions = {}) {
        const headers = new Headers({
            ...options.headers,
            accept: "application/json",
            authorization: `Bearer ${credentials.token}`,
        });

        if (options.contentType) headers.set("content-type", options.contentType);

        const timeout = options.streaming
            ? undefined
            : AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS);

        const signal =
            options.signal && timeout
                ? AbortSignal.any([options.signal, timeout])
                : (options.signal ?? timeout);

        const dispatcher = options.streaming
            ? streamingAgent(credentials.certificate)
            : credentials.certificate
              ? pinnedAgent(credentials.certificate)
              : undefined;

        let response: Awaited<ReturnType<typeof fetch>>;

        try {
            response = await fetch(`${base}${path}`, {
                method,
                headers,
                body: options.body,
                signal,
                // The API server never redirects; following one would reach hosts the URL check refused.
                redirect: "error",
                dispatcher,
            });
        } catch (error) {
            // undici reports every network failure as "fetch failed"; its cause says which.
            if (signal?.aborted || !(error instanceof TypeError)) throw error;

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
        cacheKey,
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

export type KubernetesClient = Omit<ReturnType<typeof kubernetesClient>, "cacheKey"> & {
    cacheKey?: string;
};

function safeJson(text: string) {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}
