import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { createDb } from "@clowder/db";
import { OpenAPIHandler } from "@orpc/openapi/node";
import { ORPCError, onError } from "@orpc/server";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { ApiKeyContext } from "../packages/api/src/context";
import { publicRouter } from "../packages/api/src/public-api";
import { dropTestDatabase } from "./database";
import { insertUserWithOrganization } from "./users";

/** The only key the served API accepts; any other gets a 401, like an unknown key. */
export const apiKey = "clowder-test-key";

// SAFETY: every server here listens on a TCP port.
export const port = (server: Pick<Server, "address">) => (server.address() as AddressInfo).port;

export async function listen(server: Server) {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

    return server;
}

export async function close(server: Server | undefined) {
    await new Promise((done) => (server ? server.close(done) : done(undefined)));
}

/**
 * A fresh database with one organization, and `/api/v1` served for it over HTTP the way
 * apps/web/src/routes/api/v1/[...rest] serves it. Points the Alchemy provider at it through
 * `CLOWDER_URL` and `CLOWDER_API_KEY`, its CI credentials.
 */
export async function serveClowderApi(prefix: string) {
    const databaseName = `clowder_${prefix}_${randomUUID().replaceAll("-", "")}`;
    const admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
    await admin.$client.query(`CREATE DATABASE "${databaseName}"`);

    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${databaseName}`;
    const db = createDb({ DATABASE_URL: url.toString() });
    await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

    const organizationId = await insertUserWithOrganization(
        db,
        "owner",
        "Owner",
        "owner@example.test",
    );

    // Errors a route doesn't declare are missing from the spec, so SDKs generated from it
    // (distilled's) can't type them; `stop` fails the suite on any.
    const undeclared = new Set<string>();

    const handler = new OpenAPIHandler(publicRouter, {
        clientInterceptors: [
            onError((error, { path, errors }) => {
                if (error instanceof ORPCError && !Object.hasOwn(errors, error.code))
                    undeclared.add(`${path.join(".")} returned an undeclared ${error.code}`);
            }),
        ],
    });

    const key: ApiKeyContext = { id: "test-key", name: "test", organizationId };

    const server = await listen(
        createServer((req, res) => {
            if (req.headers["x-api-key"] !== apiKey) {
                res.writeHead(401, { "content-type": "application/json" });
                res.end(JSON.stringify({ code: "UNAUTHORIZED", message: "Invalid API key." }));

                return;
            }

            void handler.handle(req, res, {
                prefix: "/api/v1",
                context: {
                    db,
                    session: null,
                    apiKey: key,
                },
            });
        }),
    );

    process.env.CLOWDER_URL = `http://127.0.0.1:${port(server)}`;
    process.env.CLOWDER_API_KEY = apiKey;

    return {
        db,
        organizationId,
        /** The served key, whose permissions a test may limit. */
        key,
        server,
        async stop() {
            await close(server);
            await db.$client.end();
            await dropTestDatabase(admin, databaseName);
            await admin.$client.end();

            if (undeclared.size) throw new Error([...undeclared].join("\n"));
        },
    };
}
