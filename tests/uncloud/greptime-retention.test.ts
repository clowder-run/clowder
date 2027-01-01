import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import template from "../../internal/monitoring/compose.yaml?raw";
import { setRetention, sql, type GreptimeTransport } from "../../packages/uncloud/src/greptime";
import { GREPTIME_SERVICE } from "../../packages/uncloud/src/monitoring-compose";

let container: StartedTestContainer;

let url: string;

const greptime: GreptimeTransport = async (path, form, _authorization, signal) => {
    const response = await fetch(`${url}${path}`, { method: "POST", body: form, signal });

    return { status: response.status, body: await response.text(), truncated: false };
};

const query = (text: string) => sql(greptime, "password", text, AbortSignal.timeout(30_000));

const rows = async (table: string) => (await query(`SELECT count(*) FROM monitoring.${table}`))[0];

beforeAll(async () => {
    container = await new GenericContainer(parse(template).services[GREPTIME_SERVICE].image)
        .withCommand(["standalone", "start", "--http-addr", "0.0.0.0:4000"])
        .withExposedPorts(4000)
        .withWaitStrategy(Wait.forHttp("/health", 4000))
        .start();
    url = `http://${container.getHost()}:${container.getMappedPort(4000)}`;
}, 120_000);

afterAll(async () => {
    await container?.stop();
});

it("applies a new retention to tables created with their own", async () => {
    await query("CREATE DATABASE monitoring WITH (ttl = '14d')");
    // How older collectors created them: logs in a plain table, metrics in logical tables on one
    // physical table.
    await query(
        "CREATE TABLE monitoring.docker_logs (ts TIMESTAMP TIME INDEX, \"line\" STRING) WITH ('ttl' = '14d')",
    );
    await query(
        "CREATE TABLE monitoring.greptime_physical_table (ts TIMESTAMP TIME INDEX, val DOUBLE) ENGINE = metric WITH ('physical_metric_table' = '', 'ttl' = '14d')",
    );
    await query(
        "CREATE TABLE monitoring.up (ts TIMESTAMP TIME INDEX, val DOUBLE, host STRING PRIMARY KEY) ENGINE = metric WITH ('on_physical_table' = 'greptime_physical_table', 'ttl' = '14d')",
    );
    await query(
        "INSERT INTO monitoring.docker_logs (ts, \"line\") VALUES (now(), 'new'), (now() - INTERVAL '5 days', 'old')",
    );
    await query(
        "INSERT INTO monitoring.up (ts, val, host) VALUES (now(), 1, 'a'), (now() - INTERVAL '5 days', 1, 'a')",
    );

    await setRetention(greptime, "password", 1, AbortSignal.timeout(30_000));

    for (const table of ["docker_logs", "greptime_physical_table"]) {
        await query(`ADMIN flush_table('monitoring.${table}')`);
        await query(`ADMIN compact_table('monitoring.${table}')`);
    }

    expect(await rows("docker_logs")).toEqual([1]);
    expect(await rows("up")).toEqual([1]);
});
