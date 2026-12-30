import type { GreptimeTransport } from "@clowder/uncloud/greptime";
import { GREPTIME_SERVICE } from "@clowder/uncloud/monitoring-compose";
import { machineUsage, usageIssuesOf } from "@clowder/workflows/machine-usage";
import { randomUUID } from "node:crypto";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import template from "../../internal/monitoring/compose.yaml?raw";

describe("reading usage from GreptimeDB", () => {
    const clusterId = randomUUID();
    let container: StartedTestContainer | undefined;
    let url = "";

    const greptime: GreptimeTransport = async (path, form, _authorization, signal) => {
        const response = await fetch(`${url}${path}`, { method: "POST", body: form, signal });

        return { status: response.status, body: await response.text(), truncated: false };
    };

    async function sql(query: string) {
        const { body } = await greptime(
            "/v1/sql?db=public",
            new URLSearchParams({ sql: query }),
            "",
            AbortSignal.timeout(10_000),
        );

        expect(JSON.parse(body)).not.toHaveProperty("error");
    }

    beforeAll(async () => {
        container = await new GenericContainer(parse(template).services[GREPTIME_SERVICE].image)
            .withCommand(["standalone", "start", "--http-addr", "0.0.0.0:4000"])
            .withExposedPorts(4000)
            .withWaitStrategy(Wait.forHttp("/health", 4000))
            .start();
        url = `http://${container.getHost()}:${container.getMappedPort(4000)}`;
        await sql("CREATE DATABASE monitoring");

        for (const metric of ["MemTotal", "MemAvailable"])
            await sql(
                `CREATE TABLE monitoring."node_memory_${metric}_bytes" (customer_id STRING, machine_id STRING, greptime_value DOUBLE, greptime_timestamp TIMESTAMP TIME INDEX, PRIMARY KEY(customer_id, machine_id))`,
            );

        for (const metric of ["size", "avail"])
            await sql(
                `CREATE TABLE monitoring.node_filesystem_${metric}_bytes (customer_id STRING, machine_id STRING, device STRING, fstype STRING, mountpoint STRING, greptime_value DOUBLE, greptime_timestamp TIMESTAMP TIME INDEX, PRIMARY KEY(customer_id, machine_id, device, fstype, mountpoint))`,
            );

        const memory = (metric: string, machine: string, value: number, ago = 60, id = clusterId) =>
            sql(
                `INSERT INTO monitoring."node_memory_${metric}_bytes" VALUES ('${id}', '${machine}', ${value}, now() - INTERVAL '${ago} seconds')`,
            );

        await memory("MemTotal", "m1", 100);
        await memory("MemAvailable", "m1", 2, 30);
        await memory("MemAvailable", "m1", 6, 90);
        await memory("MemTotal", "m2", 1000);
        await memory("MemAvailable", "m2", 500);
        // A failed scrape, one out of the window, and another cluster's.
        await sql(
            `INSERT INTO monitoring."node_memory_MemAvailable_bytes" VALUES ('${clusterId}', 'm2', 'NaN'::DOUBLE, now() - INTERVAL '45 seconds')`,
        );
        await memory("MemAvailable", "m1", 100, 600);
        await memory("MemTotal", "m2", 100, 60, randomUUID());
        await memory("MemAvailable", "m2", 1, 60, randomUUID());

        const mounts: [
            device: string,
            fstype: string,
            mount: string,
            avail: number,
            size?: number,
        ][] = [
            ["/dev/sda1", "ext4", "/", 5],
            ["/dev/sda1", "ext4", "/var/lib/docker", 5],
            ["/dev/sdb1", "xfs", "/data", 800, 1000],
            ["/dev/loop1", "squashfs", "/snap/core", 0],
            ["snap", "fuse.snapfuse", "/snap/lxd", 0],
            ["/dev/sda2", "vfat", "/boot/efi", 0],
            ["tmpfs", "tmpfs", "/run", 0],
        ];

        const disk = (
            machine: string,
            [device, fstype, mount, avail, size = 100]: (typeof mounts)[number],
            ago: number,
        ) =>
            Promise.all(
                Object.entries({ avail, size }).map(([metric, value]) =>
                    sql(
                        `INSERT INTO monitoring.node_filesystem_${metric}_bytes VALUES ('${clusterId}', '${machine}', '${device}', '${fstype}', '${mount}', ${value}, now() - INTERVAL '${ago} seconds')`,
                    ),
                ),
            );

        for (const mount of mounts) await disk("m1", mount, 60);

        // It filled up since, and m2 last reported half an hour ago.
        await disk("m1", ["/dev/sda1", "ext4", "/", 90], 240);
        await disk("m2", ["/dev/sda1", "ext4", "/", 1000, 2000], 1800);
        // Unmounted for longer than an hour.
        await disk("m2", ["/dev/sdc1", "ext4", "/old", 0], 4000);
    }, 60_000);

    afterAll(async () => {
        await container?.stop();
    });

    it("averages memory, and takes the last measurement of each filesystem", async () => {
        const usage = await machineUsage(
            greptime,
            "password",
            clusterId,
            AbortSignal.timeout(10_000),
        );

        expect(usage.memory).toHaveLength(2);
        expect(usage.memory).toEqual(
            expect.arrayContaining([
                { machine: "m1", used: expect.closeTo(0.96) },
                { machine: "m2", used: expect.closeTo(0.5) },
            ]),
        );
        expect(usage.disk).toHaveLength(3);
        expect(usage.disk).toEqual(
            expect.arrayContaining([
                {
                    machine: "m1",
                    device: "/dev/sda1",
                    mounts: ["/", "/var/lib/docker"],
                    used: expect.closeTo(0.95),
                },
                { machine: "m2", device: "/dev/sda1", mounts: ["/"], used: expect.closeTo(0.5) },
                {
                    machine: "m1",
                    device: "/dev/sdb1",
                    mounts: ["/data"],
                    used: expect.closeTo(0.2),
                },
            ]),
        );
    });
});

describe("what counts as running low", () => {
    const root = "web-1 is running low on disk on /: 90% or more is used";
    const data = "web-1 is running low on disk on /data: 90% or more is used";
    const machines = new Set(["web-1", "web-2"]);
    const disk = (used: number, mount = "/") => ({ machine: "web-1", mounts: [mount], used });

    it("starts at the limit and ends well below it", () => {
        expect(usageIssuesOf("disk", [disk(0.89)], [], machines)).toEqual([]);
        expect(usageIssuesOf("disk", [disk(0.9)], [], machines)).toEqual([root]);
        expect(usageIssuesOf("disk", [disk(0.86)], [root], machines)).toEqual([root]);
        expect(usageIssuesOf("disk", [disk(0.84)], [root], machines)).toEqual([]);
        expect(usageIssuesOf("memory", [{ machine: "web-1", used: 0.95 }], [], machines)).toEqual([
            "web-1 is running low on memory: 95% or more is used",
        ]);
    });

    it("has an issue of its own for each filesystem", () => {
        expect(usageIssuesOf("disk", [disk(0.92, "/data"), disk(1)], [data], machines)).toEqual([
            data,
            root,
        ]);
    });

    it("keeps an issue's name when the device is mounted elsewhere too", () => {
        const sample = { machine: "web-1", mounts: ["/backup", "/data"], used: 0.87 };

        expect(usageIssuesOf("disk", [sample], [data], machines)).toEqual([data]);
    });

    it("keeps what it knows nothing new about", () => {
        const other = { machine: "web-2", mounts: ["/"], used: 0.1 };

        // The metrics are down, then only this machine's are missing.
        expect(usageIssuesOf("disk", [], [root], machines)).toEqual([root]);
        expect(usageIssuesOf("disk", [other], [root], machines)).toEqual([root]);
        // It left the cluster, or it's a Kubernetes node, which nothing else lists.
        expect(usageIssuesOf("disk", [other], [root], new Set(["web-2"]))).toEqual([]);
        expect(usageIssuesOf("disk", [other], [root], null)).toEqual([]);
        // Memory says nothing about disks.
        expect(usageIssuesOf("memory", [], [root], machines)).toEqual([]);
    });
});
