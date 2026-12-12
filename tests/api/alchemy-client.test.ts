import { createServer, type IncomingMessage, type Server } from "node:http";
import {
    ClowderApiError,
    ClowderCredentials,
    ClowderNotFound,
    orUndefined,
    request,
    waitUntil,
} from "@clowder-run/alchemy/Client";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { close, listen, port } from "../clowder-api";

type Seen = { method?: string; url?: string; key?: string; type?: string; body: string };

describe("the Alchemy provider's /api/v1 client", () => {
    let server: Server;
    let base: string;
    let seen: Seen[] = [];
    // What the next request gets back.
    let reply = { status: 200, body: "{}" };

    const read = (req: IncomingMessage) =>
        new Promise<string>((done) => {
            let body = "";
            req.on("data", (chunk) => (body += chunk));
            req.on("end", () => done(body));
        });

    beforeAll(async () => {
        server = await listen(
            createServer(async (req, res) => {
                seen.push({
                    method: req.method,
                    url: req.url,
                    key: req.headers["x-api-key"]?.toString(),
                    type: req.headers["content-type"],
                    body: await read(req),
                });
                res.writeHead(reply.status, { "content-type": "application/json" });
                res.end(reply.body);
            }),
        );
        base = `http://127.0.0.1:${port(server)}`;
    });

    afterAll(() => close(server));

    const run = <A, E>(effect: Effect.Effect<A, E, ClowderCredentials>, url = base, key = "k") =>
        Effect.runPromiseExit(
            effect.pipe(
                Effect.provide(
                    Layer.succeed(
                        ClowderCredentials,
                        Effect.succeed({ url, apiKey: Redacted.make(key) }),
                    ),
                ),
            ),
        );

    const failure = <A, E>(exit: Exit.Exit<A, E>) =>
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

    it("sends the key, and JSON only with a body", async () => {
        seen = [];
        reply = { status: 200, body: '{"id":"p"}' };

        expect(await run(request("GET", "/projects/p"), base, "secret")).toEqual(
            Exit.succeed({ id: "p" }),
        );
        await run(request("POST", "/projects", { name: "App", description: undefined }));

        expect(seen).toEqual([
            { method: "GET", url: "/api/v1/projects/p", key: "secret", type: undefined, body: "" },
            {
                method: "POST",
                url: "/api/v1/projects",
                key: "k",
                type: "application/json",
                body: '{"name":"App"}',
            },
        ]);
    });

    it("keeps a base path, with or without its trailing slash", async () => {
        seen = [];
        reply = { status: 200, body: "[]" };

        await run(request("GET", "/projects"), `${base}/clowder`);
        await run(request("GET", "/projects"), `${base}/clowder/`);

        expect(seen.map(({ url }) => url)).toEqual([
            "/clowder/api/v1/projects",
            "/clowder/api/v1/projects",
        ]);
    });

    it("tells a 404 apart from every other failure", async () => {
        reply = { status: 404, body: '{"message":"Project not found."}' };

        const notFound = failure(await run(request("GET", "/projects/p")));

        expect(notFound).toBeInstanceOf(ClowderNotFound);
        expect(notFound).toMatchObject({
            path: "/projects/p",
            message: expect.stringMatching(/^GET \S+\/api\/v1\/projects\/p: 404\./u),
        });
        expect(await run(orUndefined(request("GET", "/projects/p")))).toEqual(
            Exit.succeed(undefined),
        );

        // A refused key or a missing permission must never read as "gone": state would drop the row.
        for (const status of [401, 403, 500]) {
            reply = { status, body: '{"message":"nope"}' };

            const exit = await run(orUndefined(request("GET", "/projects/p")));

            expect(failure(exit)).toBeInstanceOf(ClowderApiError);
            expect(failure(exit)).toMatchObject({
                status,
                message: expect.stringContaining("nope"),
            });
        }
    });

    it("fails, rather than dies, on a body that isn't JSON or a server that isn't there", async () => {
        reply = { status: 200, body: "<html>proxy error</html>" };

        const notJson = failure(await run(request("GET", "/projects")));

        expect(notJson).toBeInstanceOf(ClowderApiError);
        expect(notJson).toMatchObject({ message: expect.stringContaining("expected JSON") });

        const down = await listen(createServer());
        const url = `http://127.0.0.1:${port(down)}`;
        await close(down);

        const unreachable = failure(await run(request("GET", "/projects"), url));

        expect(unreachable).toBeInstanceOf(ClowderApiError);
        expect(unreachable).toMatchObject({ status: 0 });
    });

    it("polls until done, and gives up at its timeout", async () => {
        let polls = 0;
        const poll = Effect.sync(() => ++polls);

        expect(await Effect.runPromise(waitUntil(poll, (count) => count === 2, "1 minute"))).toBe(
            2,
        );

        const exit = await Effect.runPromiseExit(waitUntil(poll, () => false, "100 millis"));

        expect(Cause.isTimeoutError(failure(exit))).toBe(true);
    });
});
