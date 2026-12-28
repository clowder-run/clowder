import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";

import type { DatabaseConfig } from "./config";
import { relations } from "./relations";

export function createDb(env: DatabaseConfig) {
    const db = drizzle({
        connection: {
            connectionString: env.DATABASE_URL,
            max: 25,
            connectionTimeoutMillis: 10_000,
            // Opening a connection costs several round trips (TCP, TLS, auth), so keep idle ones
            // for minutes instead of pg's 10s default, which made calls after a pause reconnect.
            idleTimeoutMillis: 5 * 60_000,
            keepAlive: true,
        },
        relations,
    });

    // pg emits an idle connection the server drops (a Postgres restart) on the pool; without a
    // listener Node treats it as unhandled and exits. The pool replaces the connection itself.
    db.$client.on("error", (error) =>
        console.error("Idle database connection failed:", error.message),
    );

    // One that drops while in use emits on the client instead, between the queries of a transaction
    // or under an advisory lock. Its next query rejects, which is what whoever holds it handles.
    db.$client.on("connect", (client) => client.on("error", () => {}));

    return db;
}

/** Wraps an already-checked-out PoolClient so queries reuse that connection instead of the pool. */
export function dbOnClient(client: PoolClient) {
    return drizzle({ client, relations });
}

export type Database = ReturnType<typeof createDb>;
