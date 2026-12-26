import { and, eq, isNotNull, notExists } from "drizzle-orm";
import type { Database } from "./index";
import { backupRestores, backupRuns } from "./schema";

/**
 * Drops the copy of the resource, its Variables included, from runs the bucket no longer has: only
 * a restore reads it. One that is still being restored keeps it until that's over.
 */
export async function forgetExpiredRunResources(db: Database) {
    await db
        .update(backupRuns)
        .set({ resource: null })
        .where(
            and(
                eq(backupRuns.expired, true),
                isNotNull(backupRuns.resource),
                notExists(
                    db
                        .select({ id: backupRestores.id })
                        .from(backupRestores)
                        .where(
                            and(
                                eq(backupRestores.runId, backupRuns.id),
                                eq(backupRestores.status, "running"),
                            ),
                        ),
                ),
            ),
        );
}
