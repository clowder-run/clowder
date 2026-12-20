import { Agent } from "undici";

// Past this many pinned certificates, the least recently used pool is closed, e.g. a deleted cluster's.
const MAX_PINNED_AGENTS = 64;

// One connection pool per pinned certificate, so clients built per request still reuse connections.
const pinnedAgents = new Map<string, Agent>();

/** The pool for `certificate`, moved to the end of `pinnedAgents` as the most recently used. */
export function pinnedAgent(certificate: string) {
    const agent = pinnedAgents.get(certificate) ?? new Agent({ connect: { ca: certificate } });

    pinnedAgents.delete(certificate);
    pinnedAgents.set(certificate, agent);

    for (const [oldest, evicted] of pinnedAgents) {
        if (pinnedAgents.size <= MAX_PINNED_AGENTS) break;

        pinnedAgents.delete(oldest);
        // Graceful: requests still running on it, such as followed logs, finish first.
        void evicted.close().catch(() => {});
    }

    return agent;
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
