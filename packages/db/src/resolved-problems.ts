import { lt, sql } from "drizzle-orm";
import type { Database } from "./index";
import { resolvedProblems } from "./schema";

/** How far back the bell's Resolved tab goes. */
export const RESOLVED_DAYS = 30;

export async function deleteExpiredResolvedProblems(db: Database) {
    await db
        .delete(resolvedProblems)
        .where(
            lt(resolvedProblems.resolvedAt, sql`now() - make_interval(days => ${RESOLVED_DAYS})`),
        );
}
