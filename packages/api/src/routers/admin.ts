import { ORPCError } from "@orpc/server";
import { isAdmin } from "@clowder/auth/instance-admin";
import { sharedCacheStatus, swr } from "@clowder/cache";
import { listAuditLogs } from "@clowder/db/audit";
import {
    countInstance,
    instanceActivity,
    listInstanceOrganizations,
    listInstanceUsers,
    listTroubledClusters,
    listTroubledDeployments,
} from "@clowder/db/instance";
import { getSignupsEnabled, setSignupsEnabled } from "@clowder/db/settings";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { publicProcedure, requireAuth } from "..";
import { audit, runAudited } from "../audit";
import type { Context } from "../context";

const PAGE_SIZE = 50;

const TROUBLED_LIMIT = 20;

/** For the whole install, so no organization is involved. Never through an API key. */
const instanceAdminProcedure = publicProcedure
    .use(requireAuth)
    .use(({ context, next }) => {
        if (!isAdmin(context.session.user.role))
            throw new ORPCError("FORBIDDEN", { message: "Only instance admins can do this." });

        return next();
    })
    .use(({ context, next, procedure }, input) =>
        runAudited(context, null, procedure, input, () => next()),
    );

const listInput = v.object({
    q: v.optional(v.pipe(v.string(), v.maxLength(200))),
    limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
    offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

/**
 * A running worker claims the minutely Git check as soon as it's due and moves it to the next
 * minute, so one left in the past means no worker is running.
 */
async function isWorkerRunning(db: Context["db"]) {
    const { rows } = await db.execute<{ running: boolean }>(
        sql`SELECT next_run_at > now() - interval '2 minutes' AS running
            FROM effect_mq_schedules WHERE job_name = 'WatchGitSources'`,
    );

    return rows.some(({ running }) => running);
}

async function postgresStatus(db: Context["db"]) {
    const { rows } = await db.execute<{ version: string; size: string }>(
        sql`SELECT current_setting('server_version') AS version,
                pg_database_size(current_database()) AS size`,
    );

    const { version, size } = rows[0]!;

    // Distributions append their own build, as in "18.1 (Debian 18.1-1.pgdg13+2)".
    return { version: version.split(" ")[0]!, bytes: Number(size) };
}

const release = v.object({
    tag_name: v.pipe(v.string(), v.regex(/^v\d+\.\d+\.\d+$/u)),
    html_url: v.pipe(v.string(), v.startsWith("https://github.com/")),
});

/** Null when GitHub can't be reached, like on an install without internet access. */
async function fetchLatestRelease() {
    try {
        const response = await fetch(
            "https://api.github.com/repos/clowder-run/clowder/releases/latest",
            { signal: AbortSignal.timeout(5_000) },
        );

        if (!response.ok) return null;

        const { tag_name, html_url } = v.parse(release, await response.json());

        return { version: tag_name.slice(1), url: html_url };
    } catch {
        return null;
    }
}

export const adminRouter = {
    overview: instanceAdminProcedure.handler(async ({ context: { db } }) => {
        const [counts, troubled, troubledClusters, workerRunning, cache, postgres] =
            await Promise.all([
                countInstance(db),
                listTroubledDeployments(db, TROUBLED_LIMIT),
                listTroubledClusters(db, TROUBLED_LIMIT),
                isWorkerRunning(db),
                sharedCacheStatus(),
                postgresStatus(db),
            ]);

        return { counts, troubled, troubledClusters, workerRunning, cache, postgres };
    }),
    activity: instanceAdminProcedure
        // Deployments are deleted after 90 days, so a longer window would show a false drop.
        .input(v.object({ days: v.picklist([7, 30, 90]) }))
        .handler(({ context: { db }, input }) => instanceActivity(db, input.days)),
    // Apart from the overview, so a slow GitHub never holds it up.
    latestRelease: instanceAdminProcedure.handler(() =>
        // The cache keeps entries for 10 minutes, so this asks GitHub at most that often.
        swr("admin:latest-release", 0, fetchLatestRelease),
    ),
    listUsers: instanceAdminProcedure
        .input(
            v.object({
                ...listInput.entries,
                filter: v.optional(v.picklist(["admins", "banned"])),
            }),
        )
        .handler(({ context: { db }, input }) => listInstanceUsers(db, input)),
    listOrganizations: instanceAdminProcedure
        .input(listInput)
        .handler(({ context: { db }, input }) => listInstanceOrganizations(db, input)),
    getSettings: instanceAdminProcedure.handler(async ({ context: { db } }) => ({
        signupsEnabled: await getSignupsEnabled(db),
    })),
    updateSettings: instanceAdminProcedure
        .meta(audit("instance.update_settings", "instance", ["signupsEnabled"]))
        .input(v.object({ signupsEnabled: v.boolean() }))
        .handler(({ context: { db }, input }) => setSignupsEnabled(db, input.signupsEnabled)),
    listAuditLogs: instanceAdminProcedure
        .input(
            v.object({
                cursor: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
            }),
        )
        .handler(async ({ context: { db }, input }) => {
            // One more than a page tells whether there is a next one.
            const rows = await listAuditLogs(db, null, {
                before: input.cursor,
                limit: PAGE_SIZE + 1,
            });

            const entries = rows.slice(0, PAGE_SIZE);

            return {
                entries,
                nextCursor: rows.length > PAGE_SIZE ? entries.at(-1)!.id : null,
            };
        }),
};
