import type { Database } from "./index";

/**
 * A Postgres advisory lock on a connection of its own. Nothing is held until `tryAcquire` returns
 * true. Always `release` it, acquired or not, which gives the connection back.
 */
export async function openAdvisoryLock(db: Database, key: string) {
    const client = await db.$client.connect();
    let acquired = false;

    return {
        client,
        async tryAcquire() {
            const { rows } = await client.query<{ acquired: boolean }>(
                "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
                [key],
            );

            acquired = rows[0]?.acquired === true;

            return acquired;
        },
        /** Never throws, so it can't hide why the work under the lock failed. */
        async release() {
            try {
                if (acquired)
                    await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);

                client.release();
            } catch {
                // Closing the connection frees the lock too.
                client.release(true);
            }
        },
    };
}
