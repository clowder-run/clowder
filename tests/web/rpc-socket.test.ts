import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vite-plus/test";
import "../../apps/web/src/lib/server/rpc-socket";
import * as webServices from "../../apps/web/src/services";

it("ends the call, not the server, when the session can't be read", async () => {
    // What Better Auth does while Postgres is down.
    const getSession = vi.fn().mockRejectedValue(new Error("Failed to get session"));
    const auth = { api: { getSession } };

    // SAFETY: the socket only calls auth.api.getSession.
    vi.spyOn(webServices, "getAuth").mockReturnValue(
        auth as typeof auth & ReturnType<typeof webServices.getAuth>,
    );

    const onRejection = vi.fn();
    process.on("unhandledRejection", onRejection);

    const server = createServer().on("upgrade", (request, socket, head) => {
        void globalThis.$rpcSockets?.handleUpgrade(request, socket, head);
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    // SAFETY: a TCP server that listens has an AddressInfo.
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    // @ts-expect-error Node's WebSocket takes headers, unlike the browser's the types describe.
    const socket = new WebSocket(`ws://${host}/rpc`, { headers: { origin: `http://${host}` } });

    try {
        await once(socket, "open");
        const answer = once(socket, "message");

        socket.send(
            JSON.stringify({ id: "1", kind: "request", json: { url: "/projects", body: {} } }),
        );

        const [message] = await answer;

        expect(JSON.parse(message.data)).toEqual({ id: "1", kind: "cancel" });
        expect(getSession).toHaveBeenCalledOnce();
        // Node reports an unhandled rejection only after the microtasks that follow it.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(onRejection).not.toHaveBeenCalled();
    } finally {
        process.off("unhandledRejection", onRejection);
        socket.close();
        server.close();
        vi.restoreAllMocks();
    }
});
