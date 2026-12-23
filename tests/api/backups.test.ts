import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    backupBuckets,
    backupRestores,
    backupRuns,
    backups,
    clusters,
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
    s3Buckets,
    s3Connections,
    volumes,
} from "@clowder/db/schema/index";
import * as s3 from "@clowder/s3";
import { encryptS3BucketCredentials, resolveS3Connection } from "@clowder/s3";
import * as uncloud from "@clowder/uncloud";
import type { BackupPlan } from "@clowder/uncloud/backup-agent";
import * as deployCompose from "@clowder/uncloud/deploy-compose";
import * as notifications from "@clowder/workflows/notifications/send";
import * as runtime from "@clowder/workflows/runtime";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { backupProblem, syncBackups } from "../../packages/api/src/backups/sync";
import { backupVolumes } from "../../packages/api/src/backups/volumes";
import type { Context } from "../../packages/api/src/context";
import { backupsRouter } from "../../packages/api/src/routers/backups";
import { insertUserWithOrganization } from "../users";

const signal = new AbortController().signal;

const shopSpec = `services:
    postgres:
        image: postgres:18-alpine
        environment:
            POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
        x-ports:
            - 5432:5432@host
        volumes:
            - data:/var/lib/postgresql
volumes:
    data:
`;

const filesSpec = `services:
    app:
        image: nginx
        volumes:
            - \${FILES:-uploads}:/files
            - pinned:/pinned
            - /srv:/srv
    cache:
        image: redis:8
        volumes:
            - cache:/data
volumes:
    uploads:
    pinned:
        name: shared-files
    cache:
`;

type AgentState = Record<string, Partial<Record<string, unknown>>>;

/** The sidecar as the sync sees it: two machines, what volumes they have, and an agent on each. */
const cluster: {
    volumes: Map<string, string>;
    deployed: number;
    plans: Map<string, string>;
    backups: AgentState;
    restores: AgentState;
    next: Record<string, string>;
    commands: string[][];
} = {
    next: {},
    commands: [],
    volumes: new Map(),
    deployed: 0,
    plans: new Map(),
    backups: {},
    restores: {},
};

const machines = [
    { id: "m1", name: "one", state: "Up" },
    { id: "m2", name: "two", state: "Up" },
];

const ok = <T>(data: T) => ({
    data,
    error: undefined,
    response: new Response(null, { status: 200 }),
});

type Options = {
    params?: { path?: { id?: string; container?: string } };
    body?: { command?: string[]; stdin?: string; machine?: string; name?: string };
};

const client = {
    GET: async (path: string) => {
        if (path === "/api/v1/machines") return ok({ items: machines });

        if (path === "/api/v1/volumes")
            return ok({
                items: [...cluster.volumes].map(([Name, machineId]) => ({
                    machineId,
                    machineName: machines.find(({ id }) => id === machineId)!.name,
                    volume: { Name },
                })),
            });

        // The agent's service.
        if (!cluster.deployed)
            return {
                data: undefined,
                error: { error: "not found" },
                response: new Response(null, { status: 404 }),
            };

        return ok({
            containers: machines.map(({ id }) => ({
                machineId: id,
                container: {
                    Id: id,
                    Config: { Image: "backup-agent:test" },
                    State: { Running: true },
                },
            })),
        });
    },
    POST: async (path: string, { params, body }: Options) => {
        if (path === "/api/v1/volumes") {
            cluster.volumes.set(body!.name!, body!.machine === "one" ? "m1" : "m2");

            return ok({});
        }

        const machine = params!.path!.container!;

        if (body!.command![1] === "apply") {
            cluster.plans.set(machine, body!.stdin!);

            return ok({ exitCode: 0, stdout: "", stderr: "" });
        }

        if (body!.command![1] !== "status") {
            cluster.commands.push([machine, ...body!.command!.slice(1)]);

            return ok({ exitCode: 0, stdout: "2026-12-23T03:00:00Z Backing up", stderr: "" });
        }

        const plan = cluster.plans.get(machine) ?? "";

        const status = {
            plan: createHash("sha256").update(plan).digest("hex"),
            next: cluster.next,
            backups: cluster.backups,
            restores: cluster.restores,
        };

        return ok({
            exitCode: 0,
            stdout: gzipSync(JSON.stringify(status)).toString("base64"),
            stderr: "",
        });
    },
};

// SAFETY: the code under test only calls the methods above, with the paths they answer.
vi.spyOn(uncloud, "ucClient").mockReturnValue(
    client as typeof client & ReturnType<typeof uncloud.ucClient>,
);

const deploying = vi.spyOn(deployCompose, "deployCompose").mockImplementation(async () => {
    cluster.deployed++;
});

vi.spyOn(runtime, "queueBackupSync").mockResolvedValue();

vi.spyOn(runtime, "queueBucketReconcile").mockResolvedValue();

const deletedPrefix = vi.spyOn(s3, "deleteS3Prefix").mockResolvedValue();

const deployed = vi.spyOn(runtime, "queueResourceDeployment").mockResolvedValue();

const notified = vi.spyOn(notifications, "queueBackupNotification").mockResolvedValue();

const plan = (machine: string): BackupPlan => JSON.parse(cluster.plans.get(machine) ?? "{}");

describe("which volumes can be backed up", () => {
    it("backs a database's volume up through its server, and refuses other servers' files", () => {
        const resource = { slug: "shop-abc123", settings: { env: "FILES=media" } };

        expect(backupVolumes({ ...resource, spec: shopSpec }, false)).toEqual([
            {
                name: "data",
                dockerVolume: "shop-abc123-data",
                kind: "postgres",
                service: "shop-abc123-postgres",
                unsupported: null,
            },
        ]);
        expect(backupVolumes({ ...resource, spec: filesSpec }, false)).toMatchObject([
            { name: "media", dockerVolume: "shop-abc123-media", kind: "volume", unsupported: null },
            { name: "pinned", dockerVolume: "shared-files", kind: "volume" },
            { name: "cache", unsupported: expect.stringContaining("database") },
        ]);
        expect(backupVolumes({ ...resource, spec: null }, false)).toEqual([]);
    });

    it.each([
        ["pgvector/pgvector:pg18", "/var/lib/postgresql", "", "postgres"],
        ["postgres:18", "/dumps", "", "volume"],
        ["postgres:18", "/custom", "environment: [PGDATA=/custom/data]", "postgres"],
        ["postgres:18", "/custom", "environment: { PGDATA: /custom }", "postgres"],
        ["postgres:18", "/var/lib/postgresql", "environment: { PGDATA: /custom }", "volume"],
        ["postgres:18", "/custom", "command: postgres -c data_directory=/custom/18", "postgres"],
        ["postgres:18", "/custom", "command: [postgres, -D, /custom]", "postgres"],
    ])("tells what %s keeps at %s", (image, target, environment, kind) => {
        const spec = `services:
    db:
        image: ${image}
        ${environment}
        volumes: ["data:${target}"]
volumes: { data: }
`;

        expect(backupVolumes({ slug: "a", settings: null, spec }, false)).toMatchObject([
            { name: "data", kind, unsupported: null },
        ]);
    });
});

describe("whether a backup is up to date", () => {
    const now = Date.parse("2026-12-23T12:00:00Z");
    const createdAt = new Date("2026-12-01T00:00:00Z");

    const run = (status: string, startedAt: string, error: string | null = null) => ({
        status,
        startedAt: new Date(startedAt),
        error,
    });

    it.each([
        ["fine", [run("completed", "2026-12-23T03:00:00Z")], null],
        ["overdue", [run("completed", "2026-12-22T03:00:00Z")], "The last backup is overdue."],
        [
            "failing",
            [run("completed", "2026-12-23T03:00:00Z"), run("failed", "2026-12-23T04:00:00Z", "no")],
            "no",
        ],
        [
            "running",
            [run("completed", "2026-12-23T03:00:00Z"), run("running", "2026-12-23T11:59:00Z")],
            null,
        ],
        [
            "stopped by someone",
            [run("completed", "2026-12-22T03:00:00Z"), run("stopped", "2026-12-23T03:00:00Z")],
            "The last backup is overdue.",
        ],
        ["catching up", [run("running", "2026-12-23T11:59:00Z")], null],
    ])("is %s", (_, runs, problem) => {
        const nextAt = new Date(problem?.includes("overdue") ? "2026-12-23T03:00:00Z" : now);

        expect(backupProblem({ createdAt, nextAt }, runs, now)).toBe(problem);
    });

    it("gives the first backup a while to start", () => {
        const first = (created: string) =>
            backupProblem({ createdAt: new Date(created), nextAt: null }, [], now);

        expect(first("2026-12-23T11:00:00Z")).toBeNull();
        expect(first("2026-12-23T09:00:00Z")).toBe("The last backup is overdue.");
    });
});

describe("backups (PostgreSQL)", () => {
    const databaseName = `clowder_backups_test_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    const connectionId = randomUUID();
    const shop = randomUUID();
    const files = randomUUID();
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;
    let stranger: Context;
    let bucketId: string;
    let otherBucketId: string;

    const settings = {
        cron: "0 3 * * *",
        timeZone: "Europe/Bucharest",
        keepDays: 30,
    };

    async function readyBucket(name: string) {
        const { id } = await call(
            backupsRouter.addBucket,
            { clusterId, connectionId, bucket: name },
            { context },
        );

        await db
            .update(s3Buckets)
            .set({
                status: "ready",
                encryptedCredentials: encryptS3BucketCredentials(
                    { accessKey: `${name}-access`, secretKey: `${name}-secret` },
                    id,
                ),
            })
            .where(eq(s3Buckets.resourceId, id));

        return id;
    }

    const save = (resourceId: string, volume: string, overrides = {}) =>
        call(
            backupsRouter.save,
            { projectId, resourceId, volume, bucketId, ...settings, ...overrides },
            { context },
        );

    const stored = async (id: string) =>
        (await db.select().from(backups).where(eq(backups.id, id)))[0]!;

    beforeAll(async () => {
        vi.stubEnv("APP_SECRET", "backups-test-secret-that-is-at-least-32-bytes");
        vi.stubEnv("BACKUP_AGENT_IMAGE", "backup-agent:test");
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.href });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const person = async (id: string) => {
            const organizationId = await insertUserWithOrganization(db, id, id, `${id}@test.dev`);

            // SAFETY: procedures only read the user's id and the active organization.
            return {
                db,
                session: { user: { id }, session: { activeOrganizationId: organizationId } },
            } as Context;
        };

        context = await person("owner");
        stranger = await person("stranger");
        const organizationId = context.session!.session.activeOrganizationId!;

        await db.insert(clusters).values({
            id: clusterId,
            name: "Cluster",
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "token",
            organizationId,
        });
        await db.insert(projects).values({ id: projectId, name: "Shop", clusterId });
        await db.insert(s3Connections).values({
            id: connectionId,
            organizationId,
            name: "S3",
            ...(await resolveS3Connection(
                {
                    provider: "generic",
                    endpoint: "https://s3.example.com",
                    region: "us-east-1",
                    forcePathStyle: true,
                    accessKey: "access",
                    secretKey: "secret",
                },
                organizationId,
                connectionId,
            )),
        });
        await db.insert(resources).values([
            {
                id: shop,
                name: "postgres",
                slug: "shop-abc123",
                type: "database",
                spec: shopSpec,
                settings: { env: "POSTGRES_PASSWORD=secret", engine: "postgresql" },
                projectId,
                environmentId: projectId,
            },
            {
                id: files,
                name: "files",
                slug: "files-abc123",
                spec: filesSpec,
                projectId,
                environmentId: projectId,
            },
        ]);
        bucketId = await readyBucket("backups");
        otherBucketId = await readyBucket("archive");
    }, 60_000);

    afterAll(async () => {
        vi.unstubAllEnvs();
        await db.$client.end();
        await admin.$client.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        await admin.$client.end();
    });

    beforeEach(async () => {
        await db.delete(backups);
        cluster.volumes = new Map([
            ["shop-abc123-data", "m1"],
            ["files-abc123-uploads", "m2"],
        ]);
        cluster.deployed = 0;
        cluster.plans.clear();
        cluster.backups = {};
        cluster.restores = {};
        cluster.next = {};
        cluster.commands = [];
        deletedPrefix.mockClear();
        notified.mockClear();
        deployed.mockClear();
    });

    it("makes the first bucket the default, and only refuses to remove one in use", async () => {
        const [first] = await db
            .select()
            .from(backupBuckets)
            .where(eq(backupBuckets.isDefault, true));

        expect(first?.resourceId).toBe(bucketId);

        await save(shop, "data");
        await expect(
            call(backupsRouter.removeBucket, { clusterId, bucketId }, { context }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("keeps encryption keys and passwords out of plain sight", async () => {
        const { id } = await save(shop, "data");

        const { rows } = await db.$client.query<{ key: string; resource: string }>(
            "SELECT key, resource FROM backups WHERE id = $1",
            [id],
        );

        expect(rows[0]!.key).toMatch(/^enc:v1:/u);
        expect(rows[0]!.resource).toMatch(/^enc:v1:/u);

        const seen = await call(backupsRouter.get, { projectId, resourceId: shop }, { context });

        expect(JSON.stringify(seen)).not.toContain((await stored(id)).key);
        expect(seen).toMatchObject({
            volume: { name: "data", kind: "postgres" },
            backups: [{ id }],
        });
    });

    it("moves to another bucket by starting over there, and picks up where it left off", async () => {
        const { id } = await save(files, "uploads");

        expect(await save(files, "uploads", { keepDays: 7 })).toEqual({ id });

        const moved = await save(files, "uploads", { bucketId: otherBucketId });

        expect(moved.id).not.toBe(id);
        expect(await stored(id)).toMatchObject({ enabled: false, expiresAt: expect.any(Date) });
        // Point-in-time recovery is for databases only.
        expect(await stored(moved.id)).toMatchObject({ enabled: true, pitr: false });

        await call(backupsRouter.turnOff, { backupId: moved.id }, { context });
        expect(await stored(moved.id)).toMatchObject({ enabled: false, expiresAt: null });
        expect(await save(files, "uploads", { bucketId: otherBucketId })).toEqual(moved);
    });

    it("refuses what it can't back up, and sets up many or none", async () => {
        await expect(save(files, "cache")).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(save(files, "nope")).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const many = (names: string[]) =>
            call(
                backupsRouter.saveMany,
                {
                    clusterId,
                    bucketId,
                    ...settings,
                    volumes: names.map((volume) => ({ projectId, resourceId: files, volume })),
                },
                { context },
            );

        await expect(many(["uploads", "cache"])).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await db.$count(backups)).toBe(0);
        expect(await many(["uploads", "pinned"])).toEqual({ saved: 2 });
    });

    it("stays within the organization", async () => {
        const { id } = await save(shop, "data");

        for (const attempt of [
            () => call(backupsRouter.recoveryKey, { backupId: id }, { context: stranger }),
            () => call(backupsRouter.turnOff, { backupId: id }, { context: stranger }),
            () => call(backupsRouter.list, { clusterId }, { context: stranger }),
            () => call(backupsRouter.get, { projectId, resourceId: shop }, { context: stranger }),
        ])
            await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("gives each machine only its own backups, and stores what they did", async () => {
        const { id } = await save(shop, "data");
        const other = await save(files, "uploads", { bucketId: otherBucketId });

        await syncBackups(db, signal);

        expect(cluster.deployed).toBe(1);
        expect(plan("m1").backups).toMatchObject([
            {
                id,
                kind: "postgres",
                volume: "shop-abc123-data",
                service: "shop-abc123-postgres",
                pitr: true,
                storage: { bucket: "backups", accessKey: "backups-access" },
            },
        ]);
        expect(plan("m2").backups).toMatchObject([
            { id: other.id, storage: { bucket: "archive", accessKey: "archive-access" } },
        ]);

        const run = {
            id: "run-1",
            trigger: "schedule",
            kind: "full",
            status: "completed",
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: new Date().toISOString(),
            snapshot: "base_1",
            addedBytes: 10,
        };

        cluster.backups = { [id]: { runs: [run], snapshots: ["base_1"], storedBytes: 42 } };
        await syncBackups(db, signal);
        expect(await stored(id)).toMatchObject({ storedBytes: 42, problem: null });
        expect(await db.select().from(backupRuns)).toMatchObject([
            { id: "run-1", status: "completed", expired: false },
        ]);
        // Nothing changed, so the agents weren't deployed again.
        expect(cluster.deployed).toBe(1);

        const failure = {
            ...run,
            id: "run-2",
            status: "failed",
            snapshot: undefined,
            startedAt: new Date().toISOString(),
            error: "no space",
        };

        cluster.backups = {
            [id]: { runs: [run, failure], snapshots: ["base_2"], storedBytes: 42 },
        };
        await syncBackups(db, signal);
        await syncBackups(db, signal);
        expect(await stored(id)).toMatchObject({ problem: "no space" });
        // Told once, not on every pass.
        expect(notified.mock.calls.filter(([, backupId]) => backupId === id)).toHaveLength(1);
        // The bucket no longer has it.
        expect(await db.select().from(backupRuns).where(eq(backupRuns.id, "run-1"))).toMatchObject([
            { expired: true },
        ]);
    });

    it("says why the agent doesn't start, and recovers once it does", async () => {
        const { id } = await save(shop, "data");

        deploying.mockRejectedValueOnce(new Error("pull image backup-agent:test: not found"));
        await syncBackups(db, signal, clusterId);

        expect(await stored(id)).toMatchObject({
            problem: expect.stringContaining("pull image backup-agent:test: not found"),
        });
        expect(notified).toHaveBeenCalledOnce();

        await syncBackups(db, signal);
        expect(await stored(id)).toMatchObject({ problem: null });
    });

    it("follows a running backup's log and stops it, on the machine that makes it", async () => {
        const { id } = await save(files, "uploads", { keep: { weekly: 4, yearly: 2 } });
        const nextAt = new Date(Date.now() + 3_600_000);

        await syncBackups(db, signal);
        expect(plan("m2").backups).toMatchObject([
            {
                schedule: { cron: "0 3 * * *", timeZone: "Europe/Bucharest" },
                keep: { days: 30, weekly: 4, yearly: 2 },
            },
        ]);

        cluster.next = { [id]: nextAt.toISOString() };
        cluster.backups = {
            [id]: {
                runs: [
                    {
                        id: "RUN",
                        trigger: "manual",
                        kind: "snapshot",
                        status: "running",
                        startedAt: new Date().toISOString(),
                        addedBytes: 0,
                    },
                ],
                storedBytes: 0,
            },
        };
        await syncBackups(db, signal);

        const active = () =>
            call(backupsRouter.active, { projectId, environmentId: projectId }, { context });

        const run = { backupId: id, runId: "RUN" };

        expect(await stored(id)).toMatchObject({ nextAt });
        expect(await active()).toEqual([
            { resourceId: files, volume: "uploads", running: true, problem: null },
        ]);
        expect(await call(backupsRouter.logs, run, { context })).toContain("Backing up");
        await call(backupsRouter.stop, run, { context });
        expect(cluster.commands).toEqual([
            ["m2", "logs", id, "RUN"],
            ["m2", "stop", id, "RUN"],
        ]);

        for (const attempt of [
            () => call(backupsRouter.logs, run, { context: stranger }),
            () => call(backupsRouter.stop, run, { context: stranger }),
        ])
            await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND" });

        expect(
            await call(
                backupsRouter.active,
                { projectId, environmentId: projectId },
                { context: stranger },
            ),
        ).toEqual([]);
    });

    it("only deletes a bucket's files once the agent has let go of the backup", async () => {
        const { id } = await save(files, "uploads");

        await syncBackups(db, signal);
        cluster.backups = {
            [id]: {
                runs: [
                    {
                        id: "LONG",
                        trigger: "schedule",
                        kind: "snapshot",
                        status: "running",
                        startedAt: new Date().toISOString(),
                        addedBytes: 0,
                    },
                ],
                storedBytes: 0,
            },
        };
        await syncBackups(db, signal);
        await call(backupsRouter.turnOff, { backupId: id }, { context });
        await call(backupsRouter.remove, { backupId: id }, { context });
        await expect(
            call(backupsRouter.removeBucket, { clusterId, bucketId }, { context }),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        // The first pass tells the agent, and the second still finds it at work.
        await syncBackups(db, signal);
        await syncBackups(db, signal);
        expect(plan("m2").backups).toEqual([]);
        expect(deletedPrefix).not.toHaveBeenCalled();
        expect(await stored(id)).toMatchObject({ machineId: "m2" });

        cluster.backups = {};
        await syncBackups(db, signal);
        expect(deletedPrefix).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            "backups",
            `clowder-backups/${clusterId}/${id}/`,
            expect.anything(),
        );
        expect(await db.$count(backups)).toBe(0);
    });

    it("ends a run its agent forgot, and keeps the plan when a volume isn't listed", async () => {
        const { id } = await save(files, "uploads");

        await syncBackups(db, signal);
        await db.insert(backupRuns).values({
            id: "LOST",
            backupId: id,
            trigger: "schedule",
            kind: "snapshot",
            status: "running",
            startedAt: new Date(),
            machineId: "m2",
        });
        cluster.volumes.delete("files-abc123-uploads");
        await syncBackups(db, signal);

        expect(plan("m2").backups).toMatchObject([{ id }]);
        expect(await stored(id)).toMatchObject({ problem: expect.stringContaining("volume") });
        expect(await db.select().from(backupRuns)).toMatchObject([{ status: "stopped" }]);
    });

    it("keeps saying the log isn't archived, and tells once", async () => {
        const { id } = await save(shop, "data");

        cluster.backups = { [id]: { runs: [], storedBytes: 0, pitrError: "no space for the log" } };
        await syncBackups(db, signal);
        await syncBackups(db, signal);

        expect(await stored(id)).toMatchObject({ problem: "no space for the log" });
        expect(notified).toHaveBeenCalledOnce();
    });

    it("catches up on many runs, and stores each once", async () => {
        const { id } = await save(files, "uploads", { cron: "* * * * *" });
        const started = Date.now() - 1000 * 60_000;

        cluster.backups = {
            [id]: {
                runs: Array.from({ length: 1000 }, (_, index) => ({
                    id: `run-${index}`,
                    trigger: "schedule",
                    kind: "snapshot",
                    status: "completed",
                    startedAt: new Date(started + index * 60_000).toISOString(),
                    finishedAt: new Date(started + index * 60_000 + 1000).toISOString(),
                    snapshot: `snapshot-${index}`,
                    addedBytes: 1,
                })),
                storedBytes: 0,
            },
        };
        await syncBackups(db, signal);
        await syncBackups(db, signal);
        expect(await db.$count(backupRuns)).toBe(1000);
    });

    it("restores a database into its own volume, as it was set up back then", async () => {
        const external = `services:
    db:
        image: postgres:17-alpine
        volumes: ["live:/var/lib/postgresql/data"]
volumes:
    live: { external: true, name: shared-data }
`;

        const id = randomUUID();

        await db.insert(resources).values({
            id,
            name: "legacy",
            slug: "legacy-abc123",
            spec: external,
            projectId,
            environmentId: projectId,
        });

        try {
            const backup = await save(id, "live");
            const at = new Date();

            cluster.volumes.set("shared-data", "m1");
            cluster.backups = {
                [backup.id]: {
                    runs: [
                        {
                            id: "OLD",
                            trigger: "schedule",
                            kind: "full",
                            status: "completed",
                            startedAt: at.toISOString(),
                            finishedAt: at.toISOString(),
                            snapshot: "base_1",
                            addedBytes: 1,
                        },
                    ],
                    snapshots: ["base_1"],
                    storedBytes: 1,
                },
            };
            await syncBackups(db, signal);
            // Upgraded since: the backup's files still need the old version.
            await db
                .update(resources)
                .set({ spec: external.replace("17", "18") })
                .where(eq(resources.id, id));

            const input = { backupId: backup.id, runId: "OLD", name: "legacy-restored" };

            // Restoring a database deploys it.
            await expect(
                call(backupsRouter.restore, input, {
                    context: {
                        db,
                        session: null,
                        apiKey: {
                            id: "key",
                            name: "CI",
                            organizationId: context.session!.session.activeOrganizationId!,
                            permissions: { volumes: ["write"], resources: ["write"] },
                        },
                    },
                }),
            ).rejects.toMatchObject({ code: "FORBIDDEN" });

            const restore = await call(backupsRouter.restore, input, { context });

            cluster.restores = { [restore.id]: { status: "completed" } };
            await syncBackups(db, signal);

            const [restored] = await db
                .select()
                .from(resources)
                .where(eq(resources.name, "legacy-restored"));

            expect(restored!.draftSpec).toContain("postgres:17-alpine");
            expect(restored!.draftSpec).not.toMatch(/external|shared-data/u);
            expect(cluster.volumes.has(`${restored!.slug}-live`)).toBe(true);
        } finally {
            await db.delete(resources).where(eq(resources.id, id));
        }
    });

    it("follows the deployed volume, and stops copying one a database took over", async () => {
        const { id } = await save(files, "uploads");
        const deploymentId = randomUUID();

        await db.insert(deployments).values({
            id: deploymentId,
            clusterId,
            resourceId: files,
            name: "DeployResource",
            status: "ready",
            jobId: `deploy:${deploymentId}`,
        });
        await db.insert(resourceDeploymentInputs).values({ deploymentId, prefix: "files-abc123" });

        const edited = (settings: { env?: string } | null, spec = filesSpec) =>
            db.update(resources).set({ settings, spec }).where(eq(resources.id, files));

        try {
            // Saved, but not deployed.
            await edited({ env: "FILES=elsewhere" });
            await syncBackups(db, signal);
            expect(await stored(id)).toMatchObject({
                dockerVolume: "files-abc123-uploads",
                problem: null,
            });
            expect(plan("m2").backups).toHaveLength(1);

            await edited(null, filesSpec.replace("image: nginx", "image: mariadb"));
            await syncBackups(db, signal);
            expect(await stored(id)).toMatchObject({
                problem: expect.stringContaining("database"),
            });
            expect(plan("m2").backups).toEqual([]);
        } finally {
            await edited(null);
            await db.delete(deployments).where(eq(deployments.id, deploymentId));
        }
    });

    it("takes any cron schedule that comes round, and nothing else", async () => {
        for (const cron of ["*/30 * * * *", "0 9-17/2,22 * * 1-5", "0 0 29 2 *", "0 0 * * 7"])
            await expect(save(files, "uploads", { cron })).resolves.toBeDefined();

        for (const cron of ["", "0 3 * *", "60 3 * * *", "0 3 * * 8", "0 0 31 2 *", "*/0 * * * *"])
            await expect(save(files, "uploads", { cron })).rejects.toMatchObject({
                code: "BAD_REQUEST",
            });

        // The agent is strict about zone names, so they're stored as it knows them.
        const { id } = await save(files, "uploads", { timeZone: "europe/berlin" });

        expect(await stored(id)).toMatchObject({ timeZone: "Europe/Berlin" });

        for (const timeZone of ["+02:00", "Nowhere"])
            await expect(save(files, "uploads", { timeZone })).rejects.toMatchObject({
                code: "BAD_REQUEST",
            });
    });

    it("restores a database to a time as a new resource, and a volume as a card", async () => {
        const { id } = await save(shop, "data");
        const { id: filesId } = await save(files, "uploads");
        const from = new Date(Date.now() - 3_600_000);
        const source = { image: "postgres:18-alpine", mount: "/m", data: "/m/d", owner: "70:70" };

        await db.insert(backupRuns).values([
            {
                id: "base",
                backupId: id,
                trigger: "schedule",
                kind: "full",
                status: "completed",
                startedAt: from,
                finishedAt: from,
                snapshot: "base_1",
                source,
            },
            {
                id: "snapshot",
                backupId: filesId,
                trigger: "schedule",
                kind: "snapshot",
                status: "completed",
                startedAt: from,
                finishedAt: from,
                snapshot: "abc",
            },
        ]);

        const target = new Date(Date.now() - 1_800_000).toISOString();

        const restore = (input: {
            backupId?: string;
            runId?: string;
            target?: string;
            name?: string;
        }) =>
            call(
                backupsRouter.restore,
                { backupId: id, name: "postgres-restored", ...input },
                { context },
            );

        // Nothing says the log reaches that far.
        await expect(restore({ target })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await db
            .update(backups)
            .set({ pitrFrom: from, pitrTo: new Date() })
            .where(eq(backups.id, id));

        const database = await restore({ target });
        const card = await restore({ backupId: filesId, runId: "snapshot", name: "old uploads" });

        await syncBackups(db, signal);

        expect(plan("m1").restores).toMatchObject([
            { id: database.id, kind: "postgres", target, source },
        ]);
        expect(plan("m2").restores).toMatchObject([{ id: card.id, snapshot: "abc" }]);

        cluster.restores = {
            [database.id]: { status: "completed" },
            [card.id]: { status: "completed" },
        };
        await syncBackups(db, signal);

        const [restored] = await db
            .select()
            .from(resources)
            .where(eq(resources.name, "postgres-restored"));

        expect(restored).toMatchObject({
            type: "database",
            settings: { env: "POSTGRES_PASSWORD=secret", engine: "postgresql", prefixNames: true },
        });
        // The original keeps its port, and the new one's volume is the restored one.
        expect(restored!.draftSpec).not.toContain("5432:5432@host");
        expect(cluster.volumes.has(`${restored!.slug}-data`)).toBe(true);
        expect(deployed).toHaveBeenCalledOnce();
        expect(await db.$count(deployments, eq(deployments.resourceId, restored!.id))).toBe(1);

        expect(await db.select().from(volumes)).toMatchObject([
            { machine: "two", resourceId: expect.any(String) },
        ]);
        expect(await db.select({ status: backupRestores.status }).from(backupRestores)).toEqual([
            { status: "completed" },
            { status: "completed" },
        ]);

        // Finished ones leave the plan, so they never run again.
        await syncBackups(db, signal);
        expect(plan("m1").restores).toEqual([]);
    });

    it("keeps a deleted resource's backups for as long as they'd have been kept", async () => {
        const { id } = await save(files, "uploads", { keep: { weekly: 4, monthly: 2 } });

        await syncBackups(db, signal);
        expect(plan("m2").backups).toHaveLength(1);

        await db.execute(sql`UPDATE backups SET resource_id = NULL WHERE id = ${id}`);
        await syncBackups(db, signal);

        const { enabled, expiresAt } = await stored(id);

        expect(enabled).toBe(false);
        // Four weeks and two months of them; the longest rule wins.
        expect(Math.round((expiresAt!.getTime() - Date.now()) / 86_400_000)).toBe(62);
        expect(plan("m2").backups).toEqual([]);

        const { former } = await call(backupsRouter.list, { clusterId }, { context });

        expect(former).toMatchObject([{ id, volume: "uploads" }]);
    });
});
