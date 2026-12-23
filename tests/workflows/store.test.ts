import { once } from "node:events";
import { createServer } from "node:net";
import { Effect, Layer } from "effect";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { port } from "../clowder-api";
import {
    disposeJobStoreRuntime,
    PgLive,
    runWithJobStore,
} from "../../packages/workflows/src/store";

const { DATABASE_URL } = process.env;

afterEach(async () => {
    vi.unstubAllEnvs();
    await disposeJobStoreRuntime();
});

it("defers DATABASE_URL validation until the database layer is built", async () => {
    vi.stubEnv("DATABASE_URL", "");

    await expect(Effect.runPromise(Layer.build(PgLive).pipe(Effect.scoped))).rejects.toThrow(
        "DATABASE_URL is required.",
    );
});

it("starts the shared queue again after a failed start", async () => {
    let connections = 0;

    // A database that refuses every client, like one that is still starting.
    const refusing = createServer((socket) => {
        connections++;
        socket.destroy();
    }).listen(0, "127.0.0.1");

    await once(refusing, "listening");

    const url = new URL(DATABASE_URL ?? "");
    url.host = `127.0.0.1:${port(refusing)}`;
    vi.stubEnv("DATABASE_URL", url.href);

    await expect(runWithJobStore(Effect.void)).rejects.toThrow();

    const afterFirst = connections;

    await expect(runWithJobStore(Effect.void)).rejects.toThrow();
    expect(connections).toBeGreaterThan(afterFirst);

    refusing.close();
});
