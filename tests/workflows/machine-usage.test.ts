import type { GreptimeTransport } from "@clowder/uncloud/greptime";
import { machineUsage, usageIssuesOf } from "@clowder/workflows/machine-usage";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const exec = promisify(execFile);

describe("reading usage from GreptimeDB", () => {
    const clusterId = randomUUID();
    let container = "";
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
        container = (
            await exec("docker", [
                "run",
                "--rm",
                "-d",
                "-p",
                "127.0.0.1::4000",
                "greptime/greptimedb:v1.2.1",
                "standalone",
                "start",
                "--http-addr",
                "0.0.0.0:4000",
            ])
        ).stdout.trim();
        url = `http://${(await exec("docker", ["port", container, "4000"])).stdout.trim()}`;
        await vi.waitFor(async () => expect((await fetch(`${url}/health`)).ok).toBe(true), {
            timeout: 20_000,
            interval: 100,
        });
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
        // Out of the window, and another cluster's.
        await memory("MemAvailable", "m1", 100, 600);
        await memory("MemTotal", "m2", 100, 60, randomUUID());
        await memory("MemAvailable", "m2", 1, 60, randomUUID());

        const mounts: [device: string, fstype: string, mount: string, avail: number][] = [
            ["/dev/sda1", "ext4", "/", 5],
            ["/dev/sda1", "ext4", "/var/lib/docker", 5],
            ["/dev/sdb1", "xfs", "/data", 80],
            ["/dev/loop1", "squashfs", "/snap/core", 0],
            ["snap", "fuse.snapfuse", "/snap/lxd", 0],
            ["/dev/sda2", "vfat", "/boot/efi", 0],
            ["tmpfs", "tmpfs", "/run", 0],
        ];

        for (const [device, fstype, mount, avail] of mounts)
            for (const [metric, value] of [
                ["size", 100],
                ["avail", avail],
            ])
                await sql(
                    `INSERT INTO monitoring.node_filesystem_${metric}_bytes VALUES ('${clusterId}', 'm1', '${device}', '${fstype}', '${mount}', ${value}, now() - INTERVAL '60 seconds')`,
                );
    }, 60_000);

    afterAll(async () => {
        if (container) await exec("docker", ["stop", "-t", "0", container]);
    });

    it("averages memory and tells filesystems apart by device", async () => {
        const usage = await machineUsage(
            greptime,
            "password",
            clusterId,
            AbortSignal.timeout(10_000),
        );

        expect(usage.memory).toEqual([
            { machine: "m1", mount: undefined, used: expect.closeTo(0.96) },
        ]);
        expect(usage.disk).toHaveLength(2);
        expect(usage.disk).toEqual(
            expect.arrayContaining([
                { machine: "m1", mount: "/", used: expect.closeTo(0.95) },
                { machine: "m1", mount: "/data", used: expect.closeTo(0.2) },
            ]),
        );
    });
});

describe("what counts as running low", () => {
    const root = "web-1 is running low on disk on /: 90% or more is used";
    const data = "web-1 is running low on disk on /data: 90% or more is used";
    const machines = new Set(["web-1", "web-2"]);
    const disk = (used: number, mount = "/") => ({ machine: "web-1", mount, used });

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

    it("keeps what it knows nothing new about", () => {
        const other = { machine: "web-2", mount: "/", used: 0.1 };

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
