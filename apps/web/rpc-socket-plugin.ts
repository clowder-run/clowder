import type { Plugin, ViteDevServer } from "vite";

/** Hands /rpc WebSocket upgrades on the dev server to oRPC, leaving Vite's HMR socket alone. */
export function rpcSocket(): Plugin {
    let server: ViteDevServer;

    return {
        name: "clowder-rpc-socket",
        configureServer(devServer) {
            server = devServer;

            server.httpServer?.on("upgrade", (request, socket, head) => {
                if (new URL(request.url ?? "/", "http://localhost").pathname !== "/rpc") return;

                // hooks.server.ts sets the handler once the first page has rendered; until
                // then the client just reconnects.
                if (globalThis.$rpcSockets)
                    void globalThis.$rpcSockets
                        .handleUpgrade(request, socket, head)
                        .catch(() => socket.destroy());
                else socket.destroy();
            });
        },
        // Socket calls never go through SvelteKit, which only re-imports hooks.server.ts (and so
        // the router) on the next page request. Vite has already invalidated the changed file and
        // its importers, so this re-runs rpc-socket.ts only when the change reached it, and that
        // reconnects open tabs to the new router.
        hotUpdate() {
            if (this.environment.name !== "ssr" || !globalThis.$rpcSockets) return;

            server
                .ssrLoadModule("/src/lib/server/rpc-socket.ts")
                .catch((error: Error) => server.config.logger.error(error.message));
        },
    };
}
