import { unwrap, type UcClient } from "./index";
import { GREPTIME_SERVICE } from "./monitoring-compose";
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
