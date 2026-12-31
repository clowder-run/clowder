import { Agent } from "undici";

// Past this many pinned certificates, the least recently used pool is closed, e.g. a deleted cluster's.
const MAX_PINNED_AGENTS = 64;

// One connection pool per pinned certificate, so clients built per request still reuse connections.
const pinnedAgents = new Map<string, Agent>();

// Shared pool without a body timeout for long-lived public-CA streams (watches, followed logs).
let sharedStreamingAgent: Agent | undefined;

export type PinnedAgentOptions = {
    /** Disable undici's default 5-minute bodyTimeout for long-lived streams (watches, log tails). */
    streaming?: boolean;
};

/** The pool for `certificate`, moved to the end of `pinnedAgents` as the most recently used. */
export function pinnedAgent(certificate: string, options: PinnedAgentOptions = {}) {
    const key = options.streaming ? `stream:\0${certificate}` : certificate;

    const agent =
        pinnedAgents.get(key) ??
        new Agent({
            connect: { ca: certificate },
            // Polls come every 15 to 60 seconds; undici's 4 would pay a TLS handshake for each.
            keepAliveTimeout: 60_000,
            ...(options.streaming && { bodyTimeout: 0 }),
        });

    pinnedAgents.delete(key);
    pinnedAgents.set(key, agent);

    for (const [oldest, evicted] of pinnedAgents) {
        if (pinnedAgents.size <= MAX_PINNED_AGENTS) break;

        pinnedAgents.delete(oldest);
        // Graceful: requests still running on it, such as followed logs, finish first.
        void evicted.close().catch(() => {});
    }

    return agent;
}

/** Pool with `bodyTimeout: 0` for long-lived streams (pinned when `certificate` is given). */
export function streamingAgent(certificate?: string | null) {
    if (certificate) return pinnedAgent(certificate, { streaming: true });

    sharedStreamingAgent ??= new Agent({ bodyTimeout: 0 });

    return sharedStreamingAgent;
}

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
export function connectionFailure(cause: Error["cause"]) {
    if (!(cause instanceof Error)) return "the connection failed";

    const code = "code" in cause ? String(cause.code) : "";

    return connectionFailures.get(code) ?? cause.message;
}
