import { onError } from "@orpc/server";
import { experimental_RPCHandler as RPCHandler } from "@orpc/server/crossws";
import type { Context } from "@clowder/api/context";
import { appRouter } from "@clowder/api/routers/index";
import type { Peer } from "crossws";
import crossws from "crossws/adapters/node";
import { createRequestLogger } from "evlog";

import { env } from "../../env.server";
import { getAuth, getDb } from "../../services";
import { socketClientAddress } from "./client-address";
import { logRpcError } from "./rpc-errors";
import { checkSocketOrigin } from "./rpc-origin";

/** A socket message has no request lifecycle, so each failed call emits its own event. */
function logFailure<T>(error: T) {
    const log = createRequestLogger({ method: "WS", path: "/rpc" });

    logRpcError(log, error instanceof Error ? error : new Error(String(error)));
    log.emit();
}

const handler = new RPCHandler(appRouter, { interceptors: [onError(logFailure)] });

const sessionReads = new WeakMap<Peer, Promise<Context["session"]>>();

/**
 * Read per call, so sign-outs and organization switches apply immediately. Calls a page sends
 * together share the read already in flight instead of each waiting on its own.
 */
function readSession(peer: Peer) {
    let read = sessionReads.get(peer);

    if (!read) {
        read = getAuth()
            .api.getSession({ headers: peer.request.headers })
            .finally(() => sessionReads.delete(peer));
        sessionReads.set(peer, read);
    }

    return read;
}

const calls = new Set<Promise<unknown>>();

/** Waits for calls still running after their socket closed, so a shutdown doesn't cut a change in half. */
export async function finishCalls() {
    await Promise.allSettled(calls);
}

// What a client may leave unread, such as a terminal's output on a stalled network. Nothing slows
// the calls down, so past this the rest would pile up in memory.
const MAX_UNREAD_BYTES = 64 * 1024 * 1024;

const sockets = crossws({
    // Replaces the response compression the HTTP RPC handler had. Small frames are not worth it.
    // maxPayload: ws defaults to 100 MB, even before login; 8 MiB matches the sidecar's body limit.
    serverOptions: { perMessageDeflate: { threshold: 1024 }, maxPayload: 8 * 1024 * 1024 },
    hooks: {
        upgrade(request) {
            const rejected = checkSocketOrigin(request.headers, env.APP_URL);

            if (rejected) throw rejected;
        },
        open(peer) {
            const send = peer.send.bind(peer);

            // crossws passes `compress: undefined` to ws, which turns compression off.
            peer.send = (data, options) => {
                if ((peer.websocket.bufferedAmount ?? 0) > MAX_UNREAD_BYTES) {
                    // Its streams end with it, and the browser reconnects.
                    peer.terminate();

                    return 0;
                }

                return send(data, { compress: true, ...options });
            };
        },
        message(peer, message) {
            const call = handler
                .message(peer, message, {
                    context: async () => ({
                        db: getDb(),
                        session: await readSession(peer),
                        ipAddress: socketClientAddress(peer.request.headers, peer.remoteAddress, {
                            header: env.ADDRESS_HEADER,
                            depth: env.XFF_DEPTH ?? 1,
                        }),
                    }),
                })
                // Reading the session can fail, and an unhandled rejection would exit the server.
                .catch(logFailure);

            calls.add(call);
            void call.finally(() => calls.delete(call));
        },
        close(peer) {
            // Aborts the streams this socket still had open.
            void handler.close(peer).catch(logFailure);
        },
        error(peer) {
            void handler.close(peer).catch(logFailure);
        },
    },
});

// Read by server.js in production and rpc-socket-plugin.ts in dev, which both live outside the
// SvelteKit bundle and so cannot import this module directly. When dev HMR re-runs this module,
// close the previous instance's sockets so open tabs reconnect to the current router.
globalThis.$rpcSockets?.closeAll(1012, "Server restarting");

globalThis.$rpcSockets = sockets;
