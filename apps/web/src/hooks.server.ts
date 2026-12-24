import { building, dev } from "$app/environment";
import type { Handle, RequestEvent } from "@sveltejs/kit";
import { sequence } from "@sveltejs/kit/hooks";
import { getRequestEvent } from "$app/server";
import { svelteKitHandler, sveltekitCookies } from "better-auth/svelte-kit";

import "./lib/server/orpc";
import { finishCalls } from "./lib/server/rpc-socket";
import { identifyUser } from "evlog/better-auth";
import { createFsDrain } from "evlog/fs";
import { createEvlogHooks } from "evlog/sveltekit";

import { CLIENT_IP_HEADER } from "@clowder/auth";
import { env } from "./env.server";
import { getAuth, getDb, setAuthCookiePlugin } from "./services";
import { startMonitoringWorker } from "@clowder/api/worker";
import { stopWorker } from "@clowder/workflows/lifecycle";

/** WebSocket calls (rpc-socket.ts) read sessions outside any request, with no response to set cookies on. */
function currentRequestEvent(): RequestEvent | undefined {
    try {
        return getRequestEvent();
    } catch {
        return undefined;
    }
}

// Forwards cookies set by server-side auth calls (session cache refreshes, active organization
// changes) to the browser.
setAuthCookiePlugin(
    // SAFETY: better-auth skips cookie forwarding when the getter returns no event.
    sveltekitCookies(currentRequestEvent as () => RequestEvent),
);

// Server modules also execute during `vite build` (SSR analysis). The worker
// must only run in a live server, never at build time. With USE_INTERNAL_WORKER=false,
// the separate apps/worker container runs it instead.
if (!building && env.USE_INTERNAL_WORKER !== false) {
    startMonitoringWorker(getDb());
}

// adapter-node emits this once every HTTP request is done, but idle database connections would keep
// the process alive until it's killed.
if (!building)
    process.once(
        "sveltekit:shutdown",
        () => void Promise.allSettled([finishCalls(), stopWorker()]).then(() => process.exit(0)),
    );

const { handle: evlogHandle, handleError } = createEvlogHooks({
    drain: dev ? createFsDrain() : undefined,
});

// Better Auth rate-limits by this header. It always comes from the connection (or the proxy
// header set by ADDRESS_HEADER), so a client cannot pick its own address.
const clientIpHandle: Handle = ({ event, resolve }) => {
    event.request.headers.set(CLIENT_IP_HEADER, event.getClientAddress());

    return resolve(event);
};

const authHandle: Handle = async ({ event, resolve }) => {
    const authInstance = getAuth();

    return svelteKitHandler({
        event,
        resolve,
        auth: authInstance,
        building,
    });
};

// Runs after authHandle, so Better Auth's own routes never get here. Every load, action and
// oRPC call (including in-process SSR calls) reads this one session instead of its own.
const sessionHandle: Handle = async ({ event, resolve }) => {
    const session = await getAuth().api.getSession({ headers: event.request.headers });

    event.locals.session = session;

    if (session) identifyUser(event.locals.log, session, { maskEmail: true });

    const response = await resolve(event);

    // Apps on sibling subdomains get the session cookie, so one could frame a page and steal clicks.
    response.headers.set("x-frame-options", "SAMEORIGIN");

    return response;
};

export const handle = sequence(clientIpHandle, evlogHandle, authHandle, sessionHandle);

export { handleError };
