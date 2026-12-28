import { randomUUID } from "node:crypto";
import { createDb } from "@clowder/db";
import { openAdvisoryLock } from "@clowder/db/advisory-lock";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

// An error nobody listens for ends the process, which fails the whole run here.
describe("database connections that drop while in use", () => {
    let db: ReturnType<typeof createDb>;
    let other: ReturnType<typeof createDb>;

    beforeAll(() => {
        db = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        other = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
    });

    afterAll(async () => {
        await db.$client.end();
        await other.$client.end();
    });

    /** Ends a connection like a Postgres restart does, and waits until that has reached us. */
    async function drop(pid: number) {
        await other.$client.query("SELECT pg_terminate_backend($1)", [pid]);
        await new Promise((resolve) => setTimeout(resolve, 200));
    }

    it("fails the transaction, not the process", async () => {
        const work = db.transaction(async (tx) => {
            const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);

            await drop(rows[0]!.pid);
            await tx.execute(sql`SELECT 1`);
        });

        await expect(work).rejects.toThrow();
        expect((await db.execute(sql`SELECT 1 AS one`)).rows).toEqual([{ one: 1 }]);
    });

    it("frees an advisory lock without throwing, so the work's own error is what's seen", async () => {
        const key = `clowder:test:${randomUUID()}`;
        const lock = await openAdvisoryLock(db, key);

        expect(await lock.tryAcquire()).toBe(true);

        const { rows } = await lock.client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

        await drop(rows[0]!.pid);
        await lock.release();

        const next = await openAdvisoryLock(other, key);

        expect(await next.tryAcquire()).toBe(true);
        await next.release();
    });

    it("lets one holder at a time have an advisory lock", async () => {
        const key = `clowder:test:${randomUUID()}`;
        const first = await openAdvisoryLock(db, key);
        const second = await openAdvisoryLock(db, key);

        expect(await first.tryAcquire()).toBe(true);
        expect(await second.tryAcquire()).toBe(false);
        await first.release();
        expect(await second.tryAcquire()).toBe(true);
        await second.release();
    });
});
