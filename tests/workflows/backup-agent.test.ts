import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const run = promisify(execFile);

// Unique per run: the agent works with the machine's own Docker daemon.
const id = randomUUID().slice(0, 8);

const names = {
    image: "clowder-backup-agent:test",
    network: `backup-test-${id}`,
    s3: `backup-test-${id}-s3`,
    agent: `backup-test-${id}-agent`,
    database: `backup-test-${id}-db`,
    restored: `backup-test-${id}-restored`,
};

const volumes = {
    state: `backup-test-${id}-state`,
    files: `backup-test-${id}-files`,
    data: `backup-test-${id}-data`,
    restoredFiles: `backup-test-${id}-restored-files`,
    restoredData: `backup-test-${id}-restored-data`,
    restoredNightly: `backup-test-${id}-restored-nightly`,
};

async function docker(...args: string[]) {
    const { stdout } = await run("docker", args);

    return stdout.trim();
}

const sql = (container: string, query: string) =>
    docker("exec", container, "psql", "-U", "shop", "-d", "shop", "-Atqc", query);

const databaseReady = (container: string) =>
    until(() =>
        docker("exec", container, "pg_isready", "-h", "127.0.0.1").then(
            () => true,
            () => false,
        ),
    );

const inVolume = (volume: string, command: string) =>
    docker("run", "--rm", "-v", `${volume}:/data`, "postgres:18-alpine", "sh", "-c", command);

async function until<T>(check: () => Promise<T | false>): Promise<T> {
    for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
        const result = await check();

        if (result) return result;

        await sleep(300);
    }

    throw new Error(`Timed out. The agent said:\n${await docker("logs", names.agent)}`);
}

function apply(plan: { backups: Planned[]; restores: Planned[]; leaving?: string[] }) {
    return new Promise<void>((done, fail) => {
        const child = execFile(
            "docker",
            ["exec", "-i", names.agent, "clowder-backup", "apply"],
            (error, _, stderr) => (error ? fail(new Error(stderr)) : done()),
        );

        child.stdin?.end(JSON.stringify(plan));
    });
}

type State = {
    backups: Record<
        string,
        {
            storedBytes: number;
            snapshots: string[];
            pitrFrom?: string;
            released?: boolean;
            replaced?: boolean;
            runs: {
                id: string;
                status: string;
                kind: string;
                trigger: string;
                snapshot?: string;
                error?: string;
                source?: Nested;
                system?: string;
            }[];
        }
    >;
    restores: Record<string, { status: string; error?: string }>;
};

async function status(): Promise<State> {
    const packed = await docker("exec", names.agent, "clowder-backup", "status");

    return JSON.parse(gunzipSync(Buffer.from(packed, "base64")).toString());
}

/** Parts of `BackupPlan`; the agent is what checks them. */
type Planned = Record<string, string | number | boolean | undefined | Nested>;

type Nested = Record<string, string | number | boolean>;

/** The backup's latest run, once it finished and there are `count` of them. */
const finishedRun = (backup: string, count: number) =>
    until(async () => {
        const runs = (await status()).backups[backup]?.runs ?? [];
        const last = runs.at(-1);

        return runs.length >= count && last && last.status !== "running" ? last : false;
    });

const finishedRestore = (restore: string) =>
    until(async () => {
        const state = (await status()).restores[restore];

        return state && state.status !== "running" ? state : false;
    });

const storage = (backup: string) => ({
    endpoint: `http://${names.s3}:9000`,
    region: "us-east-1",
    pathStyle: true,
    bucket: "backups",
    prefix: `clowder/${backup}`,
    accessKey: "backup-test-root",
    secretKey: "backup-test-secret",
    key: randomBytes(32).toString("hex"),
});

const schedule = { cron: "0 3 * * *", timeZone: "Europe/Bucharest" };

const files = {
    id: randomUUID(),
    kind: "volume",
    storage: storage("files"),
    volume: volumes.files,
    schedule,
    keep: { days: 7 },
};

const database = {
    id: randomUUID(),
    kind: "postgres",
    storage: storage("database"),
    service: names.database,
    volume: volumes.data,
    schedule,
    keep: { days: 7 },
    pitr: true,
};

/** What the agent names its helpers after. */
const ids = [files.id, database.id];

const slots = () => sql(names.database, "select count(*) from pg_replication_slots");

/** Runs the database that is backed up. */
const startDatabase = () =>
    docker(
        "run",
        "-d",
        "--name",
        names.database,
        "--network",
        names.network,
        "--label",
        `uncloud.service.name=${names.database}`,
        "-e",
        "POSTGRES_USER=shop",
        "-e",
        "POSTGRES_PASSWORD=secret",
        "-v",
        `${volumes.data}:/var/lib/postgresql`,
        "postgres:18-alpine",
    );

/** Starts Postgres on a restored volume, like the resource Clowder creates. */
async function startRestored(volume: string) {
    await docker(
        "run",
        "-d",
        "--name",
        names.restored,
        "-e",
        "POSTGRES_USER=shop",
        "-e",
        "POSTGRES_PASSWORD=secret",
        "-v",
        `${volume}:/var/lib/postgresql`,
        "postgres:18-alpine",
    );
    await databaseReady(names.restored);
}

describe("the backup agent", () => {
    beforeAll(async () => {
        await docker("network", "create", names.network);

        await Promise.all([
            docker("build", "-q", "-t", names.image, resolve("apps/backup-agent")),
            docker(
                "run",
                "-d",
                "--name",
                names.s3,
                "--network",
                names.network,
                "-e",
                "RUSTFS_ACCESS_KEY=backup-test-root",
                "-e",
                "RUSTFS_SECRET_KEY=backup-test-secret",
                "rustfs/rustfs:1.0.1",
            ),
            startDatabase(),
            inVolume(volumes.files, "echo one > /data/a.txt; chown 1000:1000 /data/a.txt"),
        ]);

        // restic refuses to create a bucket's repository before the server answers.
        await until(() =>
            docker(
                "run",
                "--rm",
                "--network",
                names.network,
                "--entrypoint",
                "restic",
                "-e",
                "AWS_ACCESS_KEY_ID=backup-test-root",
                "-e",
                "AWS_SECRET_ACCESS_KEY=backup-test-secret",
                "-e",
                "RESTIC_PASSWORD=x",
                names.image,
                "-r",
                `s3:http://${names.s3}:9000/backups/created`,
                "init",
            ).then(
                () => true,
                () => false,
            ),
        );
        await databaseReady(names.database);
        await docker(
            "run",
            "-d",
            "--name",
            names.agent,
            "--network",
            names.network,
            "-v",
            "/var/run/docker.sock:/var/run/docker.sock",
            "-v",
            `${volumes.state}:/state`,
            names.image,
        );
    }, 240_000);

    afterAll(async () => {
        await docker("rm", "-fv", names.agent).catch(() => {});

        // Its log streams and unfinished jobs outlive it.
        const helpers = await Promise.all(
            ids.map((helper) => docker("ps", "-aq", "--filter", `name=${helper}`).catch(() => "")),
        );

        await docker(
            "rm",
            "-fv",
            names.s3,
            names.database,
            names.restored,
            ...helpers.join("\n").split("\n").filter(Boolean),
        ).catch(() => {});
        await docker("volume", "rm", "-f", ...Object.values(volumes)).catch(() => {});
        await docker("network", "rm", names.network).catch(() => {});
    });

    it("backs up right away, then restores a volume and a database to a point in time", async () => {
        await sql(names.database, "create table orders (id int); insert into orders values (1)");
        await apply({ backups: [files, database], restores: [] });

        const [first, full] = await Promise.all([
            finishedRun(files.id, 1),
            finishedRun(database.id, 1),
        ]);

        expect(first).toMatchObject({ status: "completed", kind: "snapshot", trigger: "schedule" });
        expect(full.error).toBeUndefined();
        expect(full).toMatchObject({
            status: "completed",
            kind: "full",
            source: {
                image: expect.stringMatching(/^postgres@sha256:/u),
                mount: "/var/lib/postgresql",
                data: "/var/lib/postgresql/18/docker",
                owner: "70:70",
            },
        });
        // The first backup is enough to restore to any later moment.
        expect(
            await until(async () => (await status()).backups[database.id]?.pitrFrom ?? false),
        ).toBeTruthy();

        await sql(names.database, "insert into orders values (2)");
        await sleep(1100);
        const target = await sql(names.database, "select to_json(now())#>>'{}'");
        await sleep(1100);
        await sql(names.database, "drop table orders; create table later (id int)");
        await inVolume(volumes.files, "echo two > /data/a.txt");

        // A second backup, asked for by hand, only uploads what changed.
        await apply({
            backups: [
                { ...files, request: "again" },
                { ...database, request: "again" },
            ],
            restores: [],
        });

        const [, delta] = await Promise.all([
            finishedRun(files.id, 2),
            finishedRun(database.id, 2),
        ]);

        expect(delta).toMatchObject({ status: "completed", kind: "delta", trigger: "manual" });

        await docker("volume", "create", volumes.restoredFiles);
        await docker("volume", "create", volumes.restoredData);

        const restores = {
            files: {
                id: randomUUID(),
                kind: "volume",
                storage: files.storage,
                volume: volumes.restoredFiles,
                snapshot: first.snapshot,
            },
            database: {
                id: randomUUID(),
                kind: "postgres",
                storage: database.storage,
                volume: volumes.restoredData,
                target: new Date(target).toISOString(),
                source: full.source,
            },
            // A restore must never write over data.
            occupied: {
                id: randomUUID(),
                kind: "volume",
                storage: files.storage,
                volume: volumes.files,
                snapshot: first.snapshot,
            },
        };

        await apply({
            backups: [
                { ...files, request: "again" },
                { ...database, request: "again" },
            ],
            restores: Object.values(restores),
        });

        expect(await finishedRestore(restores.files.id)).toMatchObject({ status: "completed" });
        expect(await finishedRestore(restores.database.id)).toMatchObject({ status: "completed" });
        expect(await finishedRestore(restores.occupied.id)).toMatchObject({
            status: "failed",
            error: expect.stringContaining("already has data"),
        });

        expect(
            await inVolume(volumes.restoredFiles, "cat /data/a.txt; stat -c %u:%g /data/a.txt"),
        ).toBe("one\n1000:1000");
        expect(await inVolume(volumes.files, "cat /data/a.txt")).toBe("two");

        await startRestored(volumes.restoredData);

        expect(await sql(names.restored, "select string_agg(id::text, ',') from orders")).toBe(
            "1,2",
        );
        expect(await sql(names.restored, "select to_regclass('later') is null")).toBe("t");
        expect((await status()).backups[database.id]?.storedBytes).toBeGreaterThan(1_000_000);
    }, 240_000);

    it("restores a backup made without point-in-time recovery, and keeps no log for it", async () => {
        const nightly = { ...database, pitr: false, request: "nightly" };

        await sql(names.database, "create table nightly (id int); insert into nightly values (7)");
        await apply({ backups: [nightly], restores: [] });

        const run = await finishedRun(database.id, 3);

        expect(run.error).toBeUndefined();
        expect(await until(async () => (await slots()) === "0")).toBe(true);

        await docker("volume", "create", volumes.restoredNightly);

        const restore = {
            id: randomUUID(),
            kind: "postgres",
            storage: database.storage,
            volume: volumes.restoredNightly,
            snapshot: run.snapshot,
            source: run.source,
        };

        await apply({ backups: [nightly], restores: [restore] });
        expect(await finishedRestore(restore.id)).toEqual(
            expect.objectContaining({ status: "completed" }),
        );
        await docker("rm", "-fv", names.restored);
        await startRestored(volumes.restoredNightly);

        expect(await sql(names.restored, "select id from nightly")).toBe("7");

        // Back on, for the next test.
        await apply({ backups: [{ ...nightly, pitr: true }], restores: [] });
        expect(await until(async () => (await slots()) === "1")).toBe(true);
    }, 180_000);

    it("deletes only backups older than they are kept for", async () => {
        const restic = (...args: string[]) =>
            docker(
                "run",
                "--rm",
                "--network",
                names.network,
                "--entrypoint",
                "restic",
                "-v",
                `${volumes.files}:/data:ro`,
                "-e",
                "AWS_ACCESS_KEY_ID=backup-test-root",
                "-e",
                "AWS_SECRET_ACCESS_KEY=backup-test-secret",
                "-e",
                `RESTIC_PASSWORD=${files.storage.key}`,
                names.image,
                "-r",
                `s3:http://${names.s3}:9000/backups/${files.storage.prefix}/restic`,
                "--host",
                "clowder",
                ...args,
            );

        const years = async () => {
            // SAFETY: what `restic snapshots --json` prints.
            const found = JSON.parse(await restic("snapshots", "--json", "--no-lock")) as {
                time: string;
            }[];

            return found.map(({ time }) => time.slice(0, 4)).toSorted();
        };

        const recent = await years();

        for (const old of ["2019-01-01", "2020-01-01", "2020-06-01"])
            await restic("backup", "/data", "--time", `${old} 00:00:00`);

        // The newest of the last two years that have one, besides the week's.
        const kept = { ...files, request: "expiry", keep: { days: 7, yearly: 2 } };

        await apply({ backups: [kept, database], restores: [] });

        const saved = await finishedRun(files.id, 1);

        expect(await until(async () => !(await years()).includes("2019"))).toBe(true);
        expect(await years()).toEqual(["2020", ...recent, recent[0]]);

        const log = await docker("exec", names.agent, "clowder-backup", "logs", files.id, saved.id);

        expect(log).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z Backing up/u);
        expect(log).toMatch(/Saved snapshot \w{8}: \d+ new/u);
        expect(log).not.toContain(files.storage.secretKey);

        // A second full backup in the same place: the first one, its deltas and their log can go.
        const next = { ...database, id: randomUUID(), keep: { days: 0 } };

        ids.push(next.id);

        await apply({ backups: [files, next], restores: [] });

        const { snapshot } = await finishedRun(next.id, 1);

        // Set once it cleaned up, from what WAL-G still lists.
        const left = await until(async () => {
            const state = (await status()).backups[next.id];

            return state?.storedBytes ? state.snapshots : false;
        });

        expect(left).toEqual([snapshot]);
    }, 180_000);

    it("stops a backup when asked to, and doesn't start it over", async () => {
        const endless = { ...files, id: randomUUID() };

        ids.push(endless.id);
        const helper = `clowder-backup-${endless.id}`;

        await apply({ backups: [database, endless], restores: [] });
        await until(async () => (await docker("ps", "-aq", "--filter", `name=${helper}`)) !== "");
        // Whatever it does next takes forever.
        await docker("pause", names.s3);

        const started = (await status()).backups[endless.id]!.runs[0]!;

        await docker("exec", names.agent, "clowder-backup", "stop", endless.id, started.id);
        await docker("unpause", names.s3);

        expect(await finishedRun(endless.id, 1)).toMatchObject({ status: "stopped" });
        expect(await docker("ps", "-aq", "--filter", `name=${helper}`)).toBe("");
        await expect(
            docker("exec", names.agent, "clowder-backup", "stop", endless.id, started.id),
        ).rejects.toThrow("isn't running anymore");

        await sleep(6_000);
        expect((await status()).backups[endless.id]!.runs).toHaveLength(1);
    }, 90_000);

    it("goes on after losing its state, but never backs up another volume's database", async () => {
        const runs = (await status()).backups[database.id]!.runs.length;

        expect(runs).toBeGreaterThan(0);
        await docker("exec", names.agent, "rm", "/state/state.json");
        await docker("restart", "-t", "1", names.agent);

        // The log was still streaming, with nothing left to say since when.
        expect(await finishedRun(database.id, 1)).toMatchObject({ status: "completed" });

        const elsewhere = { ...database, id: randomUUID(), volume: volumes.files, pitr: false };

        ids.push(elsewhere.id);
        await apply({ backups: [database, elsewhere], restores: [] });
        expect(await finishedRun(elsewhere.id, 1)).toMatchObject({
            status: "failed",
            error: expect.stringContaining("doesn't keep its data in the volume"),
        });
    }, 120_000);

    it("lets go of a stopped database's backup, and of its log once it's back", async () => {
        expect(await slots()).toBe("1");
        await docker("stop", names.database);
        await apply({ backups: [], restores: [], leaving: [database.id, files.id] });

        const released = await until(async () => {
            const { backups } = await status();

            return backups[database.id]?.released && backups[files.id]?.released ? backups : false;
        });

        // How they ended is there until Clowder has read it.
        expect(released[database.id]!.runs.length).toBeGreaterThan(0);

        await docker("start", names.database);
        await databaseReady(names.database);
        expect(await until(async () => (await slots()) === "0")).toBe(true);

        await apply({ backups: [], restores: [] });
        expect(await until(async () => Object.keys((await status()).backups).length === 0)).toBe(
            true,
        );
    }, 120_000);

    it("never writes a new database's log over the old one's", async () => {
        const first = { ...database, id: randomUUID(), storage: storage("first") };

        ids.push(first.id);
        await apply({ backups: [first], restores: [] });
        const { system } = await finishedRun(first.id, 1);

        expect(system).toMatch(/^\d+$/u);
        await docker("rm", "-fv", names.database);
        await docker("volume", "rm", volumes.data);
        await startDatabase();
        await databaseReady(names.database);
        await apply({ backups: [{ ...first, request: "again" }], restores: [] });

        expect(await finishedRun(first.id, 2)).toMatchObject({
            status: "failed",
            error: expect.stringContaining("has a new database"),
        });
        expect((await status()).backups[first.id]?.replaced).toBe(true);

        // Neither does an agent that forgot, once Clowder tells it.
        const later = { ...first, id: randomUUID(), system, pitr: false };

        ids.push(later.id);
        await apply({ backups: [later], restores: [] });
        expect(await finishedRun(later.id, 1)).toMatchObject({ status: "failed" });
        expect((await status()).backups[later.id]?.replaced).toBe(true);
        expect(await slots()).toBe("0");
    }, 120_000);
});
