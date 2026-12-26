import { sql } from "drizzle-orm";
import type { Database } from "./index";
import { backupRestores, backupRuns } from "./schema";

// One batch per hourly health check.
const BATCH_SIZE = 1000;

/**
 * Drops the copy of the resource, its Variables included, from runs that left the bucket a month
 * ago: only a restore reads it. Until then a run may turn up in the bucket again. One that is still
 * being restored keeps it until that's over.
 */
export async function forgetExpiredRunResources(db: Database) {
    await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
        // Rows a sync or delete holds wait for the next hour.
        await tx.execute(sql`
            update ${backupRuns} set resource = null where ${backupRuns.id} in (
                select ${backupRuns.id} from ${backupRuns}
                where ${backupRuns.expired} and ${backupRuns.resource} is not null
                    and ${backupRuns.expiredAt} < now() - interval '30 days'
                    and not exists (
                        select 1 from ${backupRestores}
                        where ${backupRestores.runId} = ${backupRuns.id}
                            and ${backupRestores.status} = 'running'
                    )
                limit ${BATCH_SIZE} for update of ${backupRuns} skip locked
            )
        `);
    });
}
