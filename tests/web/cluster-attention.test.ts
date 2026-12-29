import { describe, expect, it } from "vite-plus/test";
import {
    clusterProblems,
    monitoringNotice,
    outdatedVersions,
    updateNotice,
    type MachineUsage,
} from "../../apps/web/src/lib/components/clusters/attention";
import { axisLabels } from "../../apps/web/src/lib/components/clusters/latency";
import { machineSystem, osLogo } from "../../apps/web/src/lib/components/clusters/os";
import { usageAmount } from "../../apps/web/src/lib/observability";

const GiB = 1024 ** 3;

const now = Date.parse("2026-12-24T10:00:00Z");

const machine = (name: string, daemonVersion = "0.22.0", dockerVersion = "29.1.2") => ({
    id: name,
    name,
    daemonVersion,
    dockerVersion,
});

function using(disk: number, memory = 4, cpu = 1): MachineUsage {
    return {
        cpu: usageAmount(cpu, 4),
        memory: usageAmount(memory * GiB, 8 * GiB),
        disk: usageAmount(disk * GiB, 80 * GiB),
    };
}

const quiet = {
    clusterId: "c1",
    machines: [machine("fsn-1"), machine("hel-1")],
    issues: [],
    usage: new Map([
        ["fsn-1", using(20)],
        ["hel-1", using(20)],
    ]),
    notices: [],
    now,
};

describe("a cluster's problems", () => {
    it("are none while everything is fine, however busy the CPU is", () => {
        const usage = new Map([["fsn-1", using(20, 4, 4)]]);

        expect(clusterProblems({ ...quiet, usage })).toEqual([]);
    });

    it("say how much is left on a full disk, and link to that machine", () => {
        const usage = new Map([["hel-1", using(77.6)]]);

        expect(clusterProblems({ ...quiet, usage })).toEqual([
            {
                level: "error",
                title: "hel-1 is almost out of disk",
                detail: "2.4 of 80 GiB left",
                action: {
                    label: "Show usage",
                    href: "/observability/machines?clusters=c1&machine=c1%3Ahel-1",
                },
            },
        ]);
    });

    it("share one row between machines with the same trouble", () => {
        const names = ["a", "b", "c", "d"];
        const usage = new Map(names.map((name) => [name, using(70, 7.4)]));
        const two = { ...quiet, machines: names.slice(0, 2).map((name) => machine(name)), usage };
        const four = { ...two, machines: names.map((name) => machine(name)) };

        expect(clusterProblems(two).map(({ title }) => title)).toEqual([
            "a and b are running low on disk",
            "a and b are running low on memory",
        ]);
        expect(clusterProblems(four)[0]).toMatchObject({
            title: "4 machines are running low on disk",
            detail: undefined,
            action: { href: "/observability/machines?clusters=c1" },
        });
    });

    it("say which machine is behind instead of only that versions differ", () => {
        const problems = clusterProblems({
            ...quiet,
            machines: [machine("fsn-1"), machine("ash-1", "0.9.0", "28.5.1")],
            issues: ["machine daemon or Docker versions differ"],
        });

        expect(problems).toEqual([
            {
                level: "warning",
                title: "ash-1 runs older versions",
                detail: "Uncloud 0.9.0 and Docker 28.5.1, behind the others",
            },
        ]);
    });

    it("come worst first, with an error's own text beside what failed", () => {
        const problems = clusterProblems({
            ...quiet,
            issues: ["hel-1 did not respond: rpc error: code = Unavailable", "fsn-1 is down"],
            notices: [{ level: "info", title: "Monitoring isn't set up" }],
        });

        expect(problems.map(({ level, title, detail }) => [level, title, detail])).toEqual([
            ["error", "fsn-1 is down", ""],
            ["warning", "hel-1 did not respond", "rpc error: code = Unavailable"],
            ["info", "Monitoring isn't set up", undefined],
        ]);
    });

    it("include failing backups and buckets, not volumes without a backup", () => {
        const failing = {
            volume: "clickhouse-data",
            lastBackupAt: new Date(now - 2 * 86_400_000),
            backup: { problem: "hel-1: no space left on device" },
        };

        const problems = clusterProblems({
            ...quiet,
            backups: {
                buckets: [
                    { name: "main", status: "ready", error: null },
                    { name: "spare", status: "failed", error: "Access denied" },
                ],
                volumes: [
                    failing,
                    { volume: "uploads", lastBackupAt: null, backup: null },
                    { volume: "pg", lastBackupAt: null, backup: { problem: null } },
                ],
            },
        });

        expect(problems.map(({ title, detail }) => [title, detail])).toEqual([
            ["Setting up backup bucket spare failed", "Access denied"],
            [
                "clickhouse-data isn't being backed up",
                "Last backup 2 days ago. hel-1: no space left on device",
            ],
        ]);
    });

    it("include what Caddy reports, its metrics only while monitoring runs", () => {
        const caddy = {
            resourceId: "caddy",
            monitoring: false,
            missingMetrics: ["per_host"],
            metricsEndpointOutdated: true,
            reconciliationErrors: [{ machine: "fsn-1" }],
        };

        const titles = (monitoring: boolean) =>
            clusterProblems({ ...quiet, caddy: { ...caddy, monitoring } }).map(
                ({ title }) => title,
            );

        expect(titles(false)).toEqual(["Caddy rejected its latest config"]);
        expect(titles(true)).toEqual([
            "Caddy rejected its latest config",
            "HTTP traffic isn't recorded",
        ]);
    });
});

it("finds what's behind the newest version, by number and only where one is known", () => {
    const outdated = outdatedVersions([
        machine("new", "0.22.0", "29.1.2"),
        machine("old", "0.9.10", "29.1.2"),
        { id: "silent", name: "silent" },
    ]);

    expect([...outdated]).toEqual([["old", ["Uncloud 0.9.10"]]]);
});

it("offers to set up monitoring only to who can", () => {
    expect(monitoringNotice("ready", null, true)).toBeNull();
    expect(monitoringNotice("uninitialized", null, true)?.action?.href).toBe("?dialog=initialize");
    expect(monitoringNotice("uninitialized", null, false)?.action).toBeUndefined();
    expect(monitoringNotice("failed", "No disk space", true)).toMatchObject({
        level: "error",
        detail: "No disk space",
    });
    expect(monitoringNotice("retrying", null, true)?.level).toBe("info");
});

it.each([
    ["Debian GNU/Linux 13 (trixie)", "Debian 13, amd64", "/icons/debian.svg"],
    ["Ubuntu 26.04 LTS", "Ubuntu 26.04 LTS, amd64", "/icons/ubuntu.svg"],
    ["Raspbian GNU/Linux 12 (bookworm)", "Raspbian 12, amd64", "/icons/raspberry-pi.svg"],
    [
        "Red Hat Enterprise Linux 10.0 (Coughlan)",
        "Red Hat Enterprise Linux 10.0, amd64",
        "/icons/red-hat.svg",
    ],
    ["Alpine Linux v3.22", "Alpine Linux v3.22, amd64", null],
])("names %s and finds its logo", (os, name, logo) => {
    expect(machineSystem(os, "amd64")).toBe(name);
    expect(osLogo(os)).toBe(logo);
});

it("leaves out an architecture the machine didn't report", () => {
    expect(machineSystem("NixOS 26.05 (Yarara)", null)).toBe("NixOS 26.05");
});

describe("the latency heatmap's labels", () => {
    it("start where long names begin to differ", () => {
        expect(axisLabels(["ubuntu-4gb-fsn1-1", "ubuntu-4gb-fsn1-2", "ubuntu-8gb-hel1-1"])).toEqual(
            ["4gb-fsn1-1", "4gb-fsn1-2", "8gb-hel1-1"],
        );
    });

    it("never start in the middle of a word, nor end up empty", () => {
        const domains = ["web1.example.com", "web2.example.com"];

        expect(axisLabels(domains)).toEqual(domains);
        expect(axisLabels(["shop-production", "shop-production-2"])).toEqual([
            "production",
            "production-2",
        ]);
        expect(axisLabels(["shop-production-", "shop-production-2"])).toEqual([
            "shop-production-",
            "2",
        ]);
    });

    it("are the names themselves while those are short", () => {
        expect(axisLabels(["fsn-1", "fsn-2"])).toEqual(["fsn-1", "fsn-2"]);
    });
});

it("offers an Uncloud update when a machine is behind Clowder's own version", () => {
    const update = {
        level: "info",
        title: "Uncloud 0.22.0 is available",
        action: { label: "Update", href: "?dialog=update-uncloud" },
    };

    const behind = [machine("fsn-1"), machine("hel-1", "0.21.0")];

    expect(updateNotice(behind, true)).toEqual(update);
    expect(updateNotice(behind, false)).toBeNull();
    // A nightly before the release is older than it; a later one or a development build isn't.
    expect(updateNotice([machine("fsn-1", "v0.22.0-nightly-abc1234")], true)).toEqual(update);

    for (const version of ["0.22.0", "0.23.0-nightly-abc1234", "999.0.0-dev", "unknown"])
        expect(updateNotice([machine("fsn-1", version)], true)).toBeNull();
});
