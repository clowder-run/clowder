import { unwrap, type UcClient } from "./index";
import { GREPTIME_SERVICE, MONITORING_DATABASE } from "./monitoring-compose";
import * as v from "valibot";

export class GreptimeResponseTooLargeError extends Error {
    constructor() {
        super("Monitoring database response exceeds 1 MiB.");
    }
}

export function readSqlRows(stdout: string): unknown[][] {
    const result = v.parse(
        v.object({
            code: v.exactOptional(v.number()),
            error: v.exactOptional(v.string()),
            output: v.exactOptional(
                v.array(
                    v.object({
                        records: v.exactOptional(
                            v.object({ rows: v.exactOptional(v.array(v.array(v.unknown()))) }),
                        ),
                    }),
                ),
            ),
        }),
        JSON.parse(stdout),
    );

    if (result.error || (result.code !== undefined && result.code !== 0) || !result.output)
        throw new Error("Monitoring database query failed.");

    return result.output.flatMap((output) => output.records?.rows?.map((row) => [...row]) ?? []);
}

/**
 * How a request reaches the monitoring database's HTTP API on port 4000: a form POST to `path`
 * with Greptime's Basic `authorization`, answered with a body capped at 1 MiB (`truncated` past it).
 */
export type GreptimeTransport = (
    path: string,
    form: URLSearchParams,
    authorization: string,
    signal: AbortSignal,
) => Promise<{ status: number; body: string; truncated: boolean }>;

/** Through the sidecar, which reaches the monitoring service over the Uncloud network. */
export function sidecarTransport(uc: UcClient): GreptimeTransport {
    return (path, form, authorization, signal) =>
        unwrap(
            uc.POST("/api/v1/services/{name}/http", {
                params: { path: { name: GREPTIME_SERVICE } },
                body: {
                    port: 4000,
                    path,
                    form: Object.fromEntries(form),
                    headers: { Authorization: authorization },
                },
                signal,
            }),
        );
}

export async function sql(
    greptime: GreptimeTransport,
    password: string,
    query: string,
    signal: AbortSignal,
) {
    return readSqlRows(
        await monitoringRequest(
            greptime,
            password,
            "/v1/sql?db=public",
            new URLSearchParams({ sql: query }),
            signal,
        ),
    );
}

/**
 * Keeps metrics and logs for `days`; the next compactions delete what is older. Alloy used to
 * create its tables with a retention of their own, which wins over the database's, so that goes.
 * Metrics' logical tables refuse the change, and keep their rows in a physical table that takes it.
 */
export async function setRetention(
    greptime: GreptimeTransport,
    password: string,
    days: number,
    signal: AbortSignal,
) {
    await sql(
        greptime,
        password,
        `ALTER DATABASE ${MONITORING_DATABASE} SET 'ttl'='${days}d'`,
        signal,
    );

    const tables = await sql(
        greptime,
        password,
        `SELECT table_name FROM information_schema.tables WHERE table_schema = '${MONITORING_DATABASE}' AND create_options LIKE '%ttl=%' AND create_options NOT LIKE '%on_physical_table=%'`,
        signal,
    );

    for (const [table] of tables)
        await sql(
            greptime,
            password,
            `ALTER TABLE ${MONITORING_DATABASE}."${String(table)}" UNSET 'ttl'`,
            signal,
        );
}

/** Query the private monitoring HTTP API. */
export async function monitoringRequest(
    greptime: GreptimeTransport,
    password: string,
    path: string,
    parameters: URLSearchParams,
    signal: AbortSignal,
) {
    const result = await greptime(
        path,
        parameters,
        `Basic ${Buffer.from(`clowder:${password}`).toString("base64")}`,
        signal,
    );

    if (result.truncated) throw new GreptimeResponseTooLargeError();

    if (result.status < 200 || result.status >= 300)
        throw new Error("Monitoring database query failed.");

    return result.body;
}
