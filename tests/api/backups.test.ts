import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { forgetExpiredRunResources } from "@clowder/db/backups";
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
import { interpolateCompose, resourceEnv } from "@clowder/uncloud/compose";
import * as deployCompose from "@clowder/uncloud/deploy-compose";
import * as notifications from "@clowder/workflows/notifications/send";
import * as runtime from "@clowder/workflows/runtime";
import { eq, isNull, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import YAML from "yaml";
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
    /** Old copies of volumes on other machines, by volume and machine. */
    copies: [string, string][];
    /** Services that mount a volume, and whether they run. */
    services: {
        volume: string;
        machineId: string;
        running: boolean;
        name?: string;
        image?: string;
        target?: string;
    }[];
    deployed: number;
    plans: Map<string, string>;
    backups: AgentState;
    restores: AgentState;
    next: Record<string, string>;
    commands: string[][];
    /** What's off about a machine's agent: gone, stopped, or of another version. */
    agents: Record<string, "missing" | "stopped" | "outdated">;
    /** Backups whose runs don't fit in the status of everything. */
    partial: Set<string>;
    /** The newer fields of a plan its agents know. */
    accepts: string[];
} = {
    accepts: [],
    agents: {},
    partial: new Set(),
    next: {},
    commands: [],
    volumes: new Map(),
    copies: [],
    services: [],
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
    body?: { action?: string; command?: string[]; stdin?: string; machine?: string; name?: string };
};

const client = {
    GET: async (path: string) => {
        if (path === "/api/v1/machines") return ok({ items: machines });

        if (path === "/api/v1/volumes")
            return ok({
                items: [...cluster.volumes, ...cluster.copies].map(([Name, machineId]) => ({
                    machineId,
                    machineName: machines.find(({ id }) => id === machineId)!.name,
                    volume: { Name },
                })),
            });

        if (path === "/api/v1/services")
            return ok({
                items: cluster.services.map(({ volume, machineId, running, ...service }) => ({
                    name: service.name ?? "app",
                    containers: [
                        {
                            machineId,
                            container: {
                                Config: { Image: service.image ?? "nginx", Env: null, Cmd: null },
                                State: { Running: running },
                                Mounts: [
                                    {
                                        Type: "volume",
                                        Name: volume,
                                        Destination: service.target ?? "/data",
                                    },
                                    { Type: "bind" },
                                ],
                            },
                        },
                    ],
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
            containers: machines.flatMap(({ id }) =>
                cluster.agents[id] === "missing"
                    ? []
                    : [
                          {
                              machineId: id,
                              container: {
                                  Id: id,
                                  Config: {
                                      Image: `backup-agent:${cluster.agents[id] === "outdated" ? "old" : "test"}`,
                                  },
                                  State: { Running: cluster.agents[id] !== "stopped" },
                              },
                          },
                      ],
            ),
        });
    },
    POST: async (path: string, { params, body }: Options) => {
        if (path === "/api/v1/volumes") {
            cluster.volumes.set(body!.name!, body!.machine === "one" ? "m1" : "m2");

            return ok({});
        }

        if (path === "/api/v1/services/{id}/containers/{container}/actions") {
            cluster.commands.push([params!.path!.container!, body!.action!]);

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
            accepts: cluster.accepts,
            next: cluster.next,
            backups: Object.fromEntries(
                Object.entries(cluster.backups).map(([id, state]) => [
                    id,
                    cluster.partial.has(id) && !body!.command![2]
                        ? { ...state, runs: [], snapshots: undefined, partial: true }
                        : state,
                ]),
            ),
            restores: cluster.restores,
        };

        return ok({
            exitCode: 0,
            stdout: gzipSync(JSON.stringify(status)).toString("base64"),
            stderr: "",
        });
    },
    DELETE: async (_path: string, { params }: { params: { path: { volume: string } } }) => {
        cluster.volumes.delete(params.path.volume);

        return ok({});
    },
    stream: {
        async *spreadService() {
            cluster.commands.push(["spread"]);
            yield { type: "complete" };
        },
    },
};

// SAFETY: the code under test only calls the methods above, with the paths they answer.
vi.spyOn(uncloud, "ucClient").mockReturnValue(
    client as typeof client & ReturnType<typeof uncloud.ucClient>,
);

const deploying = vi.spyOn(deployCompose, "deployCompose").mockImplementation(async () => {
    cluster.deployed++;
});

const queued = vi.spyOn(runtime, "queueBackupSync").mockResolvedValue();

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
        ["postgres:18", "/custom", "command: postgres -D '/custom/data'", "postgres"],
        [
            "postgres:18",
            "/custom",
            "command: postgres -D /etc/postgresql -c 'data_directory=/custom/18'",
            "postgres",
        ],
        // Only its configuration is there, which may point back here.
        ["postgres:18", "/var/lib/postgresql", "command: postgres -D /etc/postgresql", "postgres"],
        ["postgres:18", "/var/lib/postgresql/", "", "postgres"],
        ["postgres:18", "/custom/", "environment: { PGDATA: /custom }", "postgres"],
        ["mysql:8.4", "/var/lib/mysql", "", "mysql"],
        ["mysql:8.4", "/var/lib/mysql/", "", "mysql"],
        ["mariadb:11", "/custom", "command: --datadir=/custom/data", "mysql"],
        ["registry.test/db", "/var/lib/mysql", "x-clowder: { engine: mariadb }", "mysql"],
        ["registry.test/db", "/var/lib/mysql", "x-clowder: { engine: mysql }", "mysql"],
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

describe("volumes of MySQL images laid out differently", () => {
    it.each([
        ["bitnami/mysql:8.4", "/bitnami/mysql/data", ""],
        ["linuxserver/mariadb", "/config", ""],
        ["mariadb:11", "/var/lib/mysql", "command: --datadir=/custom"],
        ["percona/percona-xtradb-cluster:8.0", "/var/lib/mysql", ""],
    ])("are refused, not copied: %s at %s", (image, target, command) => {
        const spec = `services:
    db:
        image: ${image}
        ${command}
        volumes: ["data:${target}"]
volumes: { data: }
`;

        expect(backupVolumes({ slug: "a", settings: null, spec }, false)).toMatchObject([
            { name: "data", unsupported: expect.stringContaining("database") },
        ]);
    });
});

describe("volumes from outside a Compose file", () => {
    it("go by the name the deploy gives them", () => {
        const spec = `services:
    app: { image: nginx, volumes: ["data:/data", "named:/named"] }
volumes:
    data: { external: true }
    named: { external: true, name: shared }
`;

        expect(
            backupVolumes({ slug: "a", settings: null, spec }, false).map(
                (item) => item.dockerVolume,
            ),
        ).toEqual(["a-data", "shared"]);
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
        cluster.copies = [];
        cluster.services = [];
        cluster.deployed = 0;
        cluster.plans.clear();
        cluster.backups = {};
        cluster.restores = {};
        cluster.next = {};
        cluster.commands = [];
        cluster.agents = {};
        cluster.partial.clear();
        cluster.accepts = ["leaving", "system"];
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

    it("lists the last day's runs once per hour and outcome, and what was set up before", async () => {
        const { id } = await save(shop, "data");
        const hour = 3_600_000;
        const earlier = Math.floor(Date.now() / hour) * hour - 3 * hour;

        const run = (name: string, at: number, status: "completed" | "failed" | "running") => ({
            id: name,
            backupId: id,
            trigger: "schedule" as const,
            kind: "full" as const,
            status,
            startedAt: new Date(at),
        });

        await db
            .insert(backupRuns)
            .values([
                run("first", earlier + 60_000, "completed"),
                run("second", earlier + 120_000, "completed"),
                run("broken", earlier + 180_000, "failed"),
                run("old", earlier - 24 * hour, "completed"),
                run("long", earlier - 25 * hour, "running"),
            ]);

        const data = async () =>
            (await call(backupsRouter.list, { clusterId }, { context })).volumes.find(
                ({ volume }) => volume === "data",
            );

        const listed = await data();

        expect(listed?.runs.map((item) => [item.id, item.count]).toSorted()).toEqual([
            ["broken", 1],
            ["long", 1],
            ["second", 2],
        ]);
        expect(listed?.previous).toBeNull();

        await call(backupsRouter.turnOff, { backupId: id }, { context });
        expect(await data()).toMatchObject({ backup: null, previous: { id }, runs: [] });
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

    it("shows a backup as asked for until it's over, even when it's interrupted", async () => {
        const { id } = await save(files, "uploads");

        const requested = async () => {
            const { backups: shown } = await call(
                backupsRouter.get,
                { projectId, resourceId: files, volume: "uploads" },
                { context },
            );

            return shown[0]?.requested;
        };

        const run = (status: string) => ({
            id: "ASKED",
            trigger: "manual",
            kind: "snapshot",
            status,
            startedAt: new Date().toISOString(),
            addedBytes: 0,
        });

        await syncBackups(db, signal);
        expect(await requested()).toBe(false);

        await call(backupsRouter.run, { backupId: id }, { context });
        expect(await requested()).toBe(true);

        const { request } = await stored(id);

        cluster.backups = { [id]: { request, runs: [run("running")], storedBytes: 0 } };
        await syncBackups(db, signal);
        expect(await requested()).toBe(true);

        // Its agent restarted, and needs the request to start over.
        cluster.backups = {
            [id]: { runs: [{ ...run("failed"), interrupted: true }], storedBytes: 0 },
        };
        await syncBackups(db, signal);
        expect(await requested()).toBe(true);

        cluster.backups = { [id]: { request, runs: [run("completed")], storedBytes: 0 } };
        await syncBackups(db, signal);
        expect(await requested()).toBe(false);
    });

    it("follows a backup the schedule starts about now, but not an overdue one", async () => {
        const { id } = await save(files, "uploads");

        cluster.backups = { [id]: { runs: [], storedBytes: 0 } };

        for (const [ago, times] of [
            [1_000, 1],
            [120_000, 0],
        ] as const) {
            cluster.next = { [id]: new Date(Date.now() - ago).toISOString() };
            queued.mockClear();
            await syncBackups(db, signal);
            expect(queued).toHaveBeenCalledTimes(times);
        }
    });

    it("comes back for a backup asked for during a pass", async () => {
        const { id } = await save(files, "uploads");
        const get = client.GET;

        queued.mockClear();

        const asking = vi.spyOn(client, "GET").mockImplementationOnce(async (path) => {
            await db.update(backups).set({ request: randomUUID() }).where(eq(backups.id, id));

            return get(path);
        });

        try {
            await syncBackups(db, signal);
            expect(queued).toHaveBeenCalledTimes(1);
            // The next pass has seen it.
            await syncBackups(db, signal);
            expect(queued).toHaveBeenCalledTimes(1);
        } finally {
            asking.mockRestore();
        }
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

        // It finished after all. That's kept even though it's no longer in the plan.
        const [last] = await db.select().from(backupRuns);

        expect(last).toMatchObject({ id: "LONG", status: "running" });
        cluster.backups = {
            [id]: {
                runs: [
                    {
                        id: "LONG",
                        trigger: "schedule",
                        kind: "snapshot",
                        status: "completed",
                        startedAt: last!.startedAt.toISOString(),
                        finishedAt: new Date().toISOString(),
                        snapshot: "abc",
                        addedBytes: 1,
                    },
                ],
                storedBytes: 0,
            },
        };
        await syncBackups(db, signal);
        expect(plan("m2").leaving).toEqual([id]);
        expect(deletedPrefix).not.toHaveBeenCalled();
        expect(await db.select().from(backupRuns)).toMatchObject([
            { status: "completed", snapshot: "abc" },
        ]);

        cluster.backups[id]!.released = true;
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
        // Its agent goes on with it, and says so if the volume is really gone.
        expect(await stored(id)).toMatchObject({ problem: null });
        expect(notified).not.toHaveBeenCalled();
        expect(await db.select().from(backupRuns)).toMatchObject([{ status: "stopped" }]);
    });

    it("starts over when the volume is on another machine, away from the old agent", async () => {
        const { id } = await save(files, "uploads");

        await syncBackups(db, signal);
        expect(await stored(id)).toMatchObject({ machineId: "m2" });

        cluster.volumes.set("files-abc123-uploads", "m1");
        cluster.services = [{ volume: "files-abc123-uploads", machineId: "m1", running: true }];
        await syncBackups(db, signal);
        await syncBackups(db, signal);

        const [next] = await db.select().from(backups).where(eq(backups.enabled, true));
        const old = await stored(id);

        expect(next).toMatchObject({ volume: "uploads", cron: settings.cron, machineId: "m1" });
        expect(next!.id).not.toBe(id);
        expect(next!.key).not.toBe(old.key);
        expect(plan("m1").backups).toMatchObject([
            { id: next!.id, storage: { prefix: `clowder-backups/${clusterId}/${next!.id}` } },
        ]);
        // Still that machine's until it says it let go.
        expect(plan("m2")).toMatchObject({ backups: [], leaving: [id] });
        expect(old).toMatchObject({ enabled: false, machineId: "m2", expiresAt: expect.any(Date) });
    });

    it("backs up the copy a running service uses when several machines have one", async () => {
        const volume = "files-abc123-uploads";
        const { id } = await save(files, "uploads");

        cluster.copies = [[volume, "m1"]];
        cluster.services = [{ volume, machineId: "m1", running: false }];
        await syncBackups(db, signal);
        expect((await stored(id)).problem).toContain("no running service");

        cluster.services.push({ volume, machineId: "m2", running: true });
        await syncBackups(db, signal);
        expect(await stored(id)).toMatchObject({ problem: null, machineId: "m2" });
        expect(plan("m2").backups).toMatchObject([{ id }]);
        expect(plan("m1").backups ?? []).toEqual([]);

        // Stopping the service, or its machine going quiet, doesn't make the old copy count.
        cluster.services = [];
        await syncBackups(db, signal);
        cluster.volumes.delete(volume);
        await syncBackups(db, signal);
        expect(await stored(id)).toMatchObject({ enabled: true, problem: null, machineId: "m2" });

        cluster.volumes.set(volume, "m2");
        cluster.services = ["m1", "m2"].map((machineId) => ({ volume, machineId, running: true }));
        await syncBackups(db, signal);
        expect((await stored(id)).problem).toContain("in use on several machines");
    });

    it("restores to the machine that made the backup, not to an old copy's", async () => {
        const { id } = await save(files, "uploads");
        const at = new Date();

        // Turned off and let go of, so only its runs know the machine.
        await db.update(backups).set({ enabled: false }).where(eq(backups.id, id));
        await db.insert(backupRuns).values({
            id: "made",
            backupId: id,
            trigger: "schedule",
            kind: "snapshot",
            status: "completed",
            startedAt: at,
            finishedAt: at,
            snapshot: "abc",
            machineId: "m2",
        });
        cluster.volumes.set("files-abc123-uploads", "m1");

        await call(
            backupsRouter.restore,
            { backupId: id, runId: "made", name: "beside" },
            { context },
        );
        expect(await db.select().from(backupRestores)).toMatchObject([{ machine: "two" }]);
    });

    it("starts over when another database took the old one's place", async () => {
        const { id } = await save(shop, "data");

        await syncBackups(db, signal);
        cluster.backups = {
            [id]: { runs: [], storedBytes: 5, pitrTo: new Date().toISOString(), replaced: true },
        };
        await syncBackups(db, signal);
        cluster.backups = {};
        await syncBackups(db, signal);

        const [next] = plan("m1").backups;

        expect(next).toMatchObject({ kind: "postgres" });
        expect(next!.id).not.toBe(id);
        expect(plan("m1").leaving).toEqual([id]);
        // The old one can still go back to any moment it could.
        expect(await stored(id)).toMatchObject({ enabled: false, pitrTo: expect.any(Date) });
    });

    it("isn't overdue for the time it was turned off", async () => {
        const { id } = await save(files, "uploads");

        await call(backupsRouter.turnOff, { backupId: id }, { context });
        await db
            .update(backups)
            .set({ nextAt: new Date(Date.now() - 86_400_000), createdAt: new Date(0) })
            .where(eq(backups.id, id));
        await save(files, "uploads");
        cluster.backups = { [id]: { runs: [], storedBytes: 0 } };
        await syncBackups(db, signal);
        await syncBackups(db, signal);
        expect(await stored(id)).toMatchObject({ problem: null });
        expect(notified).not.toHaveBeenCalled();
    });

    it("starts missing agents without touching the ones at work, and replaces stopped ones", async () => {
        const { id } = await save(files, "uploads");

        await syncBackups(db, signal);
        expect(cluster.deployed).toBe(1);

        const run = {
            id: "BUSY",
            trigger: "schedule",
            kind: "snapshot",
            status: "running",
            startedAt: new Date().toISOString(),
            addedBytes: 0,
        };

        cluster.backups = { [id]: { runs: [run], storedBytes: 0 } };
        await syncBackups(db, signal);

        cluster.agents = { m1: "stopped", m2: "outdated" };
        await syncBackups(db, signal);
        expect(cluster.deployed).toBe(1);
        expect(cluster.commands).toEqual([["m1", "start"], ["spread"]]);

        // Idle now, so it's a deploy, which also brings back one someone stopped.
        const finishedAt = new Date().toISOString();

        cluster.backups = {
            [id]: { runs: [{ ...run, status: "completed", finishedAt }], storedBytes: 0 },
        };
        cluster.agents = {};
        await syncBackups(db, signal);
        cluster.agents = { m1: "stopped" };
        await syncBackups(db, signal);
        expect(cluster.deployed).toBe(2);
    });

    it("asks for a backup alone when not all of its runs fit, and notices expired ones", async () => {
        const { id } = await save(files, "uploads");

        const run = (name: string, more = {}) => ({
            id: name,
            trigger: "schedule",
            kind: "snapshot",
            status: "completed",
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            snapshot: name,
            addedBytes: 1,
            ...more,
        });

        cluster.partial.add(id);
        cluster.backups = { [id]: { runs: [run("first"), run("second")], storedBytes: 0 } };
        await syncBackups(db, signal);
        expect(await db.$count(backupRuns, eq(backupRuns.expired, false))).toBe(2);

        cluster.backups = {
            [id]: { runs: [run("first", { expired: true }), run("second")], storedBytes: 0 },
        };
        await syncBackups(db, signal);
        expect(
            await db
                .select({ id: backupRuns.id })
                .from(backupRuns)
                .where(eq(backupRuns.expired, true)),
        ).toEqual([{ id: "first" }]);
    });

    it("forgets what an expired backup ran on, unless it's being restored", async () => {
        const { id: backupId } = await save(files, "uploads");

        const month = 31 * 86_400_000;

        const run = (id: string, expiredFor?: number) => ({
            id,
            backupId,
            trigger: "schedule" as const,
            kind: "snapshot" as const,
            status: "completed" as const,
            startedAt: new Date(),
            resource: "{}",
            expired: expiredFor !== undefined,
            expiredAt: expiredFor === undefined ? null : new Date(Date.now() - expiredFor),
        });

        await db
            .insert(backupRuns)
            .values([run("kept"), run("recent", 0), run("gone", month), run("restoring", month)]);

        await db.insert(backupRestores).values({
            id: randomUUID(),
            backupId,
            runId: "restoring",
            name: "Restored",
            slug: "restored",
            dockerVolume: "restored",
            machine: "one",
            projectId,
            environmentId: projectId,
        });

        const forgotten = async () =>
            (
                await db
                    .select({ id: backupRuns.id })
                    .from(backupRuns)
                    .where(isNull(backupRuns.resource))
                    .orderBy(backupRuns.id)
            ).map(({ id }) => id);

        await forgetExpiredRunResources(db);
        expect(await forgotten()).toEqual(["gone"]);

        await db.update(backupRestores).set({ status: "completed" });
        await forgetExpiredRunResources(db);
        expect(await forgotten()).toEqual(["gone", "restoring"]);
    });

    it("shows a volume's backups while a delete holds its resource", async () => {
        await save(files, "uploads");

        await db.transaction(async (tx) => {
            await tx.select().from(resources).where(eq(resources.id, files)).for("update");

            const shown = await call(
                backupsRouter.get,
                { projectId, resourceId: files, volume: "uploads" },
                { context },
            );

            expect(shown.backups).toHaveLength(1);
        });
    });

    it("brings back the volume alone when it can't tell what ran on it", async () => {
        const { id } = await save(shop, "data");
        const other = await save(files, "uploads");
        const at = new Date();

        await db.insert(backupRuns).values({
            id: "odd",
            backupId: id,
            trigger: "schedule",
            kind: "full",
            status: "completed",
            startedAt: at,
            finishedAt: at,
            snapshot: "base_1",
            resource: JSON.stringify({
                icon: null,
                type: "compose",
                settings: null,
                spec: "services: { app: { image: nginx } }",
            }),
        });

        const restore = await call(
            backupsRouter.restore,
            { backupId: id, runId: "odd", name: "odd" },
            { context },
        );

        cluster.restores = { [restore.id]: { status: "completed", checked: true } };
        await syncBackups(db, signal);

        const [row] = await db
            .select()
            .from(backupRestores)
            .where(eq(backupRestores.id, restore.id));

        expect(row).toMatchObject({
            status: "completed",
            error: expect.stringContaining("no database"),
            resourceId: expect.any(String),
        });
        expect(deployed).not.toHaveBeenCalled();
        // The rest of the cluster went on.
        expect(plan("m2").backups).toMatchObject([{ id: other.id }]);
        await db.delete(volumes);
        await db.delete(resources).where(eq(resources.id, row!.resourceId!));
    });

    it("restores a database whose Compose file is made of anchors", async () => {
        const { id } = await save(shop, "data");
        const at = new Date();

        await db.insert(backupRuns).values({
            id: "anchors",
            backupId: id,
            trigger: "schedule",
            kind: "full",
            status: "completed",
            startedAt: at,
            finishedAt: at,
            snapshot: "base_1",
            source: { image: "postgres@sha256:abc", mount: "/m", data: "/m/d", owner: "70:70" },
            resource: JSON.stringify({
                icon: null,
                type: "compose",
                settings: { env: "DATA_DIR=/m/other" },
                spec: `x-defaults: &defaults
    restart: always
    environment: ["PGDATA=\${DATA_DIR}", KEPT=1]
x-services: &services
    app: { image: nginx }
services:
    <<: *services
    db:
        <<: *defaults
        image: postgres:latest
        volumes: ["data:/m"]
volumes: { data: }
`,
            }),
        });

        const restore = await call(
            backupsRouter.restore,
            { backupId: id, runId: "anchors", name: "anchors" },
            { context },
        );

        cluster.restores = { [restore.id]: { status: "completed", checked: true } };
        await syncBackups(db, signal);

        const [restored] = await db.select().from(resources).where(eq(resources.name, "anchors"));

        expect(YAML.parse(restored!.draftSpec!).services).toEqual({
            db: {
                restart: "always",
                // Where its files are, whatever the Variables say now.
                environment: ["KEPT=1", "PGDATA=/m/d"],
                image: "postgres@sha256:abc",
                volumes: ["data:/m"],
                "x-clowder": { variables: false },
            },
        });
    });

    it("never starts a restore it gave up on", async () => {
        const { id } = await save(files, "uploads");
        const at = new Date();

        await db.insert(backupRuns).values({
            id: "late",
            backupId: id,
            trigger: "schedule",
            kind: "snapshot",
            status: "completed",
            startedAt: at,
            finishedAt: at,
            snapshot: "abc",
        });

        const restore = await call(
            backupsRouter.restore,
            { backupId: id, runId: "late", name: "late" },
            { context },
        );

        await db
            .update(backupRestores)
            .set({ createdAt: new Date(Date.now() - 25 * 3_600_000) })
            .where(eq(backupRestores.id, restore.id));
        await syncBackups(db, signal);

        expect(plan("m2").restores).toEqual([]);
        expect(await db.select().from(backupRestores)).toMatchObject([
            { status: "failed", error: expect.stringContaining("never started") },
        ]);
    });

    it("doesn't let what only waits hold up the agent's update, or keep it polling", async () => {
        await save(files, "uploads");
        await syncBackups(db, signal);
        await db.delete(backups);
        await save(shop, "data", { bucketId: otherBucketId });
        await db
            .update(s3Buckets)
            .set({ status: "provisioning" })
            .where(eq(s3Buckets.resourceId, otherBucketId));
        await save(files, "uploads");
        cluster.agents = { m1: "outdated", m2: "outdated" };
        queued.mockClear();

        try {
            await syncBackups(db, signal);
            expect(cluster.deployed).toBe(2);
            expect(queued).not.toHaveBeenCalled();
        } finally {
            await db
                .update(s3Buckets)
                .set({ status: "ready" })
                .where(eq(s3Buckets.resourceId, otherBucketId));
        }
    });

    it("only deletes a failed restore's volume when it was found empty", async () => {
        const { id } = await save(files, "uploads");
        const at = new Date();

        await db.insert(backupRuns).values({
            id: "good",
            backupId: id,
            trigger: "schedule",
            kind: "snapshot",
            status: "completed",
            startedAt: at,
            finishedAt: at,
            snapshot: "abc",
        });

        for (const checked of [false, true]) {
            const restore = await call(
                backupsRouter.restore,
                { backupId: id, runId: "good", name: `checked ${checked}` },
                { context },
            );

            const [row] = await db
                .select()
                .from(backupRestores)
                .where(eq(backupRestores.id, restore.id));

            cluster.restores = { [restore.id]: { status: "failed", error: "no", checked } };
            await syncBackups(db, signal);
            expect(cluster.volumes.has(row!.dockerVolume)).toBe(!checked);
        }
    });

    it("only tells current agents what older ones refuse, and which database it knows", async () => {
        const { id } = await save(shop, "data");
        const at = new Date();

        await db.insert(backupRuns).values({
            id: "known",
            backupId: id,
            trigger: "schedule",
            kind: "full",
            status: "completed",
            startedAt: at,
            finishedAt: at,
            snapshot: "base_1",
            source: { image: "a", mount: "/m", data: "/m/d", owner: "70:70", system: "42" },
            machineId: "m1",
        });
        await syncBackups(db, signal);
        expect(plan("m1").backups).toMatchObject([{ id, system: "42" }]);

        // The volume left its Compose file. A restore needs the one that had it.
        const { resource } = await stored(id);

        await db
            .update(resources)
            .set({ spec: shopSpec.replaceAll("data", "renamed") })
            .where(eq(resources.id, shop));
        await syncBackups(db, signal);
        expect((await stored(id)).resource).toBe(resource);
        await db.update(resources).set({ spec: shopSpec }).where(eq(resources.id, shop));

        const running = { ...(await db.select().from(backupRuns))[0]!, id: "now" };

        await db.insert(backupRuns).values({ ...running, status: "running", finishedAt: null });
        cluster.backups = {
            [id]: {
                runs: [
                    {
                        id: "now",
                        trigger: "schedule",
                        kind: "full",
                        status: "running",
                        startedAt: at.toISOString(),
                        addedBytes: 0,
                    },
                ],
                storedBytes: 0,
            },
        };
        cluster.accepts = [];
        await call(backupsRouter.turnOff, { backupId: id }, { context });
        await save(files, "uploads");
        await syncBackups(db, signal);
        expect(plan("m1")).toEqual({ backups: [], restores: [] });
        // It isn't free to delete before an agent that knows how to say so did.
        expect(await stored(id)).toMatchObject({ machineId: "m1" });
    });

    it("keeps a moved backup as long as its oldest one, even one it only hears of now", async () => {
        const { id } = await save(files, "uploads");

        await syncBackups(db, signal);
        cluster.volumes.set("files-abc123-uploads", "m1");
        cluster.services = [{ volume: "files-abc123-uploads", machineId: "m1", running: true }];
        await syncBackups(db, signal);

        const days = async () =>
            Math.round(((await stored(id)).expiresAt!.getTime() - Date.now()) / 86_400_000);

        expect(await days()).toBe(30);

        const old = new Date(Date.now() - 90 * 86_400_000).toISOString();

        cluster.backups = {
            [id]: {
                runs: [
                    {
                        id: "old",
                        trigger: "schedule",
                        kind: "snapshot",
                        status: "completed",
                        startedAt: old,
                        finishedAt: old,
                        snapshot: "abc",
                        addedBytes: 1,
                    },
                ],
                storedBytes: 0,
            },
        };
        await syncBackups(db, signal);
        expect(await days()).toBe(90);

        // Unless someone deleted it.
        await call(backupsRouter.remove, { backupId: id }, { context });
        await syncBackups(db, signal);
        expect(await days()).toBeCloseTo(0);
    });

    it("refuses to copy a volume another resource's database runs on", async () => {
        const id = randomUUID();

        await db.insert(resources).values({
            id,
            name: "server",
            slug: "server-abc123",
            spec: `services:
    db: { image: "mariadb:11", volumes: ["live:/var/lib/mysql"] }
volumes:
    live: { external: true, name: shared-files }
`,
            projectId,
            environmentId: projectId,
        });

        try {
            await expect(save(files, "pinned")).rejects.toMatchObject({
                message: expect.stringContaining("Another database"),
            });

            const { volumes: listed } = await call(backupsRouter.list, { clusterId }, { context });

            expect(listed.find(({ volume }) => volume === "pinned")).toMatchObject({
                unsupported: expect.stringContaining("Another database"),
            });
        } finally {
            await db.delete(resources).where(eq(resources.id, id));
        }

        await expect(save(files, "pinned")).resolves.toBeDefined();

        // The server's own file only has the short name of its volume.
        try {
            await db
                .update(resources)
                .set({ spec: filesSpec.replace("shared-files", "shop-abc123-data") })
                .where(eq(resources.id, files));
            await expect(save(files, "pinned")).rejects.toMatchObject({
                message: expect.stringContaining("Another database"),
            });
        } finally {
            await db.update(resources).set({ spec: filesSpec }).where(eq(resources.id, files));
        }
    });

    it("keeps what a database ran on when it was backed up, however late it hears of it", async () => {
        const { id } = await save(shop, "data");
        const hour = 3_600_000;

        const deploy = async (spec: string, env: string, ago: number) => {
            const deploymentId = randomUUID();

            await db.insert(deployments).values({
                id: deploymentId,
                clusterId,
                resourceId: shop,
                name: "DeployResource",
                status: "ready",
                jobId: deploymentId,
                spec,
                finishedAt: new Date(Date.now() - ago),
            });
            await db
                .insert(resourceDeploymentInputs)
                .values({ deploymentId, prefix: "shop-abc123", env });
        };

        await deploy(shopSpec.replace("18", "17"), "POSTGRES_PASSWORD=old", 5 * hour);
        await deploy(shopSpec, "POSTGRES_PASSWORD=secret", hour);

        try {
            const run = (name: string, ago: number) => ({
                id: name,
                trigger: "schedule",
                kind: "full",
                status: "completed",
                startedAt: new Date(Date.now() - ago).toISOString(),
                finishedAt: new Date(Date.now() - ago).toISOString(),
                snapshot: name,
                addedBytes: 1,
            });

            cluster.backups = {
                [id]: { runs: [run("before", 2 * hour), run("after", hour / 2)], storedBytes: 0 },
            };
            await syncBackups(db, signal);

            const made = new Map(
                (await db.select().from(backupRuns)).map((row) => [row.id, row.resource]),
            );

            expect(made.get("before")).toContain("postgres:17-alpine");
            expect(made.get("before")).toContain("POSTGRES_PASSWORD=old");
            expect(made.get("after")).toContain("postgres:18-alpine");
        } finally {
            await db.delete(deployments).where(eq(deployments.resourceId, shop));
        }
    });

    it("restores a stack's database alone, on the Postgres its backup came from", async () => {
        const id = randomUUID();

        await db.insert(resources).values({
            id,
            name: "stack",
            slug: "stack-abc123",
            spec: `services:
    app:
        image: shop
        volumes: ["other:/var/lib/postgresql", "/srv/app:/app"]
    db:
        image: postgres:latest
        depends_on: [app]
        environment: { POSTGRES_PASSWORD: "\${POSTGRES_PASSWORD}" }
        healthcheck: { test: "ls $$PGDATA" }
        volumes:
            - live:/var/lib/postgresql
            - ./conf:/etc/conf:z
            - \${INIT:-/srv/scripts}/\${SET:-a}:/scripts
            - \${LOGS:-logs}:/var/log
            - { type: bind, source: /srv/init, target: /init }
            - logs:/logs
volumes:
    live: { external: true, name: live-data }
    other: { external: true, name: production }
    logs: { external: true, name: production-logs }
    nfs: { driver: local, driver_opts: { type: nfs, device: ":/production" } }
`,
            settings: {
                env: "PGDATA=/elsewhere\nSECRET=hidden\nPOSTGRES_PASSWORD=${SECRET}\nAPP=1",
            },
            projectId,
            environmentId: projectId,
        });

        try {
            const backup = await save(id, "live");
            const at = new Date(Date.now() - 7_200_000);

            const base = {
                backupId: backup.id,
                trigger: "schedule" as const,
                kind: "full" as const,
                status: "completed" as const,
                startedAt: at,
                finishedAt: at,
                source: { image: "postgres@sha256:abc", mount: "/m", data: "/m/d", owner: "70:70" },
            };

            cluster.volumes.set("live-data", "m1");
            await db.insert(backupRuns).values({ ...base, id: "picked", snapshot: "base_1" });
            await db
                .update(backups)
                .set({ pitrFrom: at, pitrTo: new Date() })
                .where(eq(backups.id, backup.id));

            const restore = await call(
                backupsRouter.restore,
                {
                    backupId: backup.id,
                    target: new Date(Date.now() - 60_000).toISOString(),
                    name: "stack-restored",
                },
                { context },
            );

            await syncBackups(db, signal);
            expect(plan("m1").restores).toMatchObject([{ snapshot: "base_1" }]);

            // One that also ended before the time, but Clowder only hears of now.
            const later = new Date(Date.now() - 3_600_000);

            await db.insert(backupRuns).values({
                ...base,
                id: "late",
                snapshot: "base_2",
                startedAt: later,
                finishedAt: later,
                source: { ...base.source, image: "postgres@sha256:def" },
            });
            await syncBackups(db, signal);
            expect(plan("m1").restores).toMatchObject([{ snapshot: "base_1" }]);

            cluster.restores = { [restore.id]: { status: "completed" } };
            await syncBackups(db, signal);

            const [restored] = await db
                .select()
                .from(resources)
                .where(eq(resources.name, "stack-restored"));

            // Its environment is what it was among the others, whatever the Variables have.
            const deployedSpec = YAML.parse(
                interpolateCompose(restored!.draftSpec!, resourceEnv(restored!)),
            );

            expect(deployedSpec.services.db.environment).toMatchObject({
                POSTGRES_PASSWORD: "hidden",
            });
            expect(deployedSpec.services.db.environment).not.toHaveProperty("APP");
            expect(YAML.parse(restored!.draftSpec!)).toEqual({
                services: {
                    db: {
                        environment: {
                            POSTGRES_PASSWORD: "${POSTGRES_PASSWORD}",
                            PGDATA: "/m/d",
                        },
                        healthcheck: { test: "ls $$PGDATA" },
                        "x-clowder": { variables: false },
                        image: "postgres@sha256:abc",
                        volumes: [
                            "live:/var/lib/postgresql",
                            "./conf:/etc/conf:z,ro",
                            "${INIT:-/srv/scripts}/${SET:-a}:/scripts:ro",
                            "${LOGS:-logs}:/var/log",
                            {
                                type: "bind",
                                source: "/srv/init",
                                target: "/init",
                                read_only: true,
                            },
                            "logs:/logs",
                        ],
                    },
                },
                volumes: { live: {}, other: {}, logs: {}, nfs: {} },
            });
        } finally {
            await db.delete(resources).where(eq(resources.id, id));
        }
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

            // Its file no longer has the volume, but a database's does.
            await edited(
                null,
                `services:
    db: { image: mariadb, volumes: ["taken:/var/lib/mysql"] }
volumes:
    taken: { name: files-abc123-uploads }
`,
            );
            await syncBackups(db, signal);
            expect(await stored(id)).toMatchObject({
                problem: expect.stringContaining("Another database"),
            });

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

    it("backs a MariaDB up and restores it as a new database, once its agent knows how", async () => {
        const id = randomUUID();

        await db.insert(resources).values({
            id,
            name: "mariadb",
            slug: "maria-abc123",
            type: "database",
            spec: `services:
    db: { image: "mariadb:11", volumes: ["data:/var/lib/mysql"] }
volumes: { data: }
`,
            settings: { env: "MARIADB_ROOT_PASSWORD=secret", engine: "mariadb" },
            projectId,
            environmentId: projectId,
        });
        cluster.volumes.set("maria-abc123-data", "m1");

        try {
            const { id: backupId } = await save(id, "data", { keep: { weekly: 4 } });

            // An older agent would take it for a volume, and copy its files.
            await syncBackups(db, signal);
            expect(plan("m1").backups).toEqual([]);

            cluster.accepts.push("mysql");
            await syncBackups(db, signal);
            expect(plan("m1").backups).toMatchObject([
                {
                    id: backupId,
                    kind: "mysql",
                    service: "maria-abc123-db",
                    keep: { weekly: 4, days: 30 },
                    pitr: false,
                },
            ]);
            expect(
                await call(backupsRouter.get, { projectId, resourceId: id }, { context }),
            ).toMatchObject({ volume: { name: "data", kind: "mysql" } });

            const at = new Date().toISOString();

            const source = {
                image: "mariadb@sha256:abc",
                mount: "/var/lib/mysql",
                data: "/var/lib/mysql",
                owner: "",
                options: ["--lower-case-table-names=1"],
            };

            cluster.backups = {
                [backupId]: {
                    runs: [
                        {
                            id: "dump",
                            trigger: "schedule",
                            kind: "snapshot",
                            status: "completed",
                            startedAt: at,
                            finishedAt: at,
                            snapshot: "abc",
                            addedBytes: 1,
                            source,
                        },
                    ],
                    storedBytes: 1,
                },
            };
            await syncBackups(db, signal);

            const restore = await call(
                backupsRouter.restore,
                { backupId, runId: "dump", name: "mariadb-restored" },
                { context },
            );

            await syncBackups(db, signal);
            expect(plan("m1").restores).toMatchObject([
                { id: restore.id, kind: "mysql", snapshot: "abc", source },
            ]);

            // One that can't restore it would never be idle enough to be replaced.
            cluster.accepts = ["leaving", "system"];

            const early = await call(
                backupsRouter.restore,
                { backupId, runId: "dump", name: "too-early" },
                { context },
            );

            await db.delete(backupRestores).where(eq(backupRestores.id, restore.id));
            await syncBackups(db, signal);
            expect(plan("m1").restores).toEqual([]);
            expect(await db.select().from(backupRestores)).toMatchObject([
                { id: early.id, status: "failed", error: expect.stringContaining("updated") },
            ]);

            const { id: _, ...columns } = (await db.select().from(backupRestores))[0]!;

            await db.insert(backupRestores).values({
                ...columns,
                id: restore.id,
                name: "mariadb-restored",
                status: "running",
            });
            cluster.accepts.push("mysql");

            cluster.restores = { [restore.id]: { status: "completed" } };
            await syncBackups(db, signal);

            const [restored] = await db
                .select()
                .from(resources)
                .where(eq(resources.name, "mariadb-restored"));

            expect(restored).toMatchObject({
                type: "database",
                settings: { env: "MARIADB_ROOT_PASSWORD=secret", engine: "mariadb" },
            });
            expect(restored!.draftSpec).toContain("mariadb@sha256:abc");
            expect(restored!.draftSpec).not.toContain("PGDATA");
            expect(cluster.volumes.has(`${restored!.slug}-data`)).toBe(true);
            expect(deployed).toHaveBeenCalledOnce();
            await db.delete(resources).where(eq(resources.id, restored!.id));
        } finally {
            await db.delete(resources).where(eq(resources.id, id));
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

        // Its files may be deleted before the restore reads them.
        await db.update(backups).set({ expiresAt: new Date() }).where(eq(backups.id, filesId));
        await expect(
            call(
                backupsRouter.restore,
                { backupId: filesId, runId: "snapshot", name: "too late" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await db.update(backups).set({ expiresAt: null }).where(eq(backups.id, filesId));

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

    describe("of volumes no resource has", () => {
        const external = (overrides = {}) =>
            call(
                backupsRouter.save,
                { clusterId, volume: "wiki-db", bucketId, ...settings, ...overrides },
                { context },
            );

        const listed = async () =>
            (await call(backupsRouter.list, { clusterId }, { context })).volumes.filter(
                ({ resourceId }) => !resourceId,
            );

        const wiki = (image: string) => ({
            name: "wiki-postgres",
            volume: "wiki-db",
            machineId: "m1",
            running: true,
            image,
            target: "/var/lib/postgresql/data",
        });

        beforeEach(() => {
            cluster.volumes.set("wiki-db", "m1");
            cluster.volumes.set("wiki-uploads", "m2");
            cluster.volumes.set("a".repeat(64), "m1");
            cluster.volumes.set("clowder-backup-cache", "m1");
            cluster.volumes.set("clowder-monitoring-greptime", "m1");
            cluster.volumes.set("clowder-monitoring-alloy", "m1");
            // A resource's first deploy, which hasn't succeeded.
            cluster.volumes.set("files-abc123-new", "m2");
            cluster.services = [wiki("postgres:17")];
        });

        it("lists them apart from a resource's, and backs them up through their server", async () => {
            await db.insert(volumes).values({ id: randomUUID(), clusterId, name: "card" });
            cluster.volumes.set("card", "m1");

            try {
                expect(await listed()).toMatchObject([
                    { volume: "wiki-db", resource: "wiki-postgres", kind: "postgres" },
                    { volume: "wiki-uploads", resource: null, kind: "volume", backup: null },
                ]);
            } finally {
                await db.delete(volumes).where(eq(volumes.name, "card"));
            }

            const many = await call(
                backupsRouter.saveMany,
                {
                    clusterId,
                    bucketId,
                    ...settings,
                    volumes: [{ projectId, resourceId: files, volume: "uploads" }],
                    external: ["wiki-db", "wiki-uploads"],
                },
                { context },
            );

            expect(many).toEqual({ saved: 3 });

            // A deleted resource's would be retired.
            await syncBackups(db, signal);

            expect(plan("m1").backups).toMatchObject([
                { kind: "postgres", volume: "wiki-db", service: "wiki-postgres", pitr: true },
            ]);
            expect(
                plan("m2")
                    .backups.map(({ volume }) => volume)
                    .toSorted(),
            ).toEqual(["files-abc123-uploads", "wiki-uploads"]);

            const seen = await call(
                backupsRouter.get,
                { clusterId, volume: "wiki-db" },
                { context },
            );

            expect(seen).toMatchObject({
                volume: { kind: "postgres" },
                backups: [{ external: true, enabled: true }],
            });
        });

        it("refuses a resource's volumes, missing ones and other databases", async () => {
            cluster.services = [wiki("mongo:8")];

            for (const volume of ["files-abc123-uploads", "nope", "wiki-db"])
                await expect(external({ volume })).rejects.toMatchObject({ code: "BAD_REQUEST" });

            expect(await db.$count(backups)).toBe(0);
        });

        it("keeps to those who reach every project", async () => {
            await expect(
                call(backupsRouter.get, { clusterId, volume: "wiki-db" }, { context: stranger }),
            ).rejects.toMatchObject({ code: "NOT_FOUND" });

            const limited: Context = {
                db,
                session: null,
                apiKey: {
                    id: randomUUID(),
                    name: "Shop",
                    organizationId: context.session!.session.activeOrganizationId!,
                    permissions: { clusters: ["read"], volumes: ["read", "write"] },
                    targets: { scope: "selected", projects: new Map([[projectId, null]]) },
                },
            };

            const { volumes: visible } = await call(
                backupsRouter.list,
                { clusterId },
                { context: limited },
            );

            expect(visible.length).toBeGreaterThan(0);
            expect(visible.every(({ resourceId }) => resourceId)).toBe(true);
            await expect(
                call(
                    backupsRouter.save,
                    { clusterId, volume: "wiki-db", bucketId, ...settings },
                    { context: limited },
                ),
            ).rejects.toMatchObject({ code: "FORBIDDEN" });
        });

        it("still lists what is backed up while the cluster doesn't answer", async () => {
            const { id } = await external();
            const get = vi.spyOn(client, "GET").mockRejectedValue(new Error("down"));

            try {
                expect(await listed()).toMatchObject([
                    { volume: "wiki-db", kind: "postgres", backup: { id } },
                ]);
            } finally {
                get.mockRestore();
            }
        });

        it("follows its service, and stops when the volume becomes something else", async () => {
            const { id } = await external();

            cluster.services = [{ ...wiki("postgres:17"), name: "wiki-db" }];
            await syncBackups(db, signal);
            expect(plan("m1").backups).toMatchObject([{ id, service: "wiki-db" }]);

            cluster.services = [wiki("nginx")];
            await syncBackups(db, signal);
            expect((await stored(id)).problem).toContain("used for something else");
            expect(plan("m1").backups).toEqual([]);
        });

        it("doesn't hold up a resource's backups when the services can't be listed", async () => {
            const { id } = await external({ volume: "wiki-uploads" });
            const answer = client.GET;

            cluster.services = [{ ...wiki("mongo:8"), volume: "wiki-uploads", machineId: "m2" }];
            await syncBackups(db, signal);
            expect(plan("m2").backups).toEqual([]);

            const other = await save(files, "uploads");

            const get = vi
                .spyOn(client, "GET")
                .mockImplementation((path) =>
                    path === "/api/v1/services"
                        ? Promise.reject(new Error("timed out"))
                        : answer(path),
                );

            try {
                await syncBackups(db, signal);
            } finally {
                get.mockRestore();
            }

            // And doesn't start copying the files of the database it stopped for.
            expect(plan("m2").backups.map((backup) => backup.id)).toEqual([other.id]);
            expect((await stored(id)).problem).toContain("support this database");
        });

        it("stays a database's while its service is being replaced", async () => {
            const { id } = await external();

            cluster.services = [];

            expect(await external({ keepDays: 7 })).toEqual({ id });
            expect(await stored(id)).toMatchObject({
                enabled: true,
                kind: "postgres",
                service: "wiki-postgres",
                keepDays: 7,
            });
            expect(await listed()).toMatchObject([
                { volume: "wiki-db", kind: "postgres" },
                { volume: "wiki-uploads" },
            ]);
        });

        it("hands over to a resource that takes the volume", async () => {
            const { id } = await external();
            const adopted = randomUUID();

            await db.insert(resources).values({
                id: adopted,
                name: "wiki",
                slug: "wiki-abc123",
                spec: `services:
    db: { image: "postgres:17", volumes: ["db:/var/lib/postgresql/data"] }
volumes:
    db: { external: true, name: wiki-db }
`,
                projectId,
                environmentId: projectId,
            });

            try {
                await save(adopted, "db");
                await syncBackups(db, signal);
                expect(plan("m1").backups).toHaveLength(1);
                // Its backups stay, for someone who reaches them to delete.
                expect(await stored(id)).toMatchObject({ enabled: false, expiresAt: null });
                await expect(external()).rejects.toMatchObject({ code: "BAD_REQUEST" });
            } finally {
                await db.delete(resources).where(eq(resources.id, adopted));
            }
        });

        it("restores into a volume of its own, without a card", async () => {
            const { id } = await external();

            await db.insert(backupRuns).values({
                id: "wiki-run",
                backupId: id,
                trigger: "schedule",
                kind: "full",
                status: "completed",
                startedAt: new Date(),
                finishedAt: new Date(),
                snapshot: "base_1",
            });

            const before = await db.$count(resources);

            const restore = await call(
                backupsRouter.restore,
                { backupId: id, runId: "wiki-run", name: "wiki restored" },
                { context },
            );

            await syncBackups(db, signal);

            const [planned] = plan("m1").restores;

            expect(planned).toMatchObject({ id: restore.id, kind: "postgres" });
            expect(cluster.volumes.has(planned!.volume)).toBe(true);
            // Not offered for a backup until it's full.
            expect((await listed()).map(({ volume }) => volume)).not.toContain(planned!.volume);

            cluster.restores = { [restore.id]: { status: "completed" } };
            await syncBackups(db, signal);

            expect(await db.select().from(backupRestores)).toMatchObject([
                { status: "completed", error: null, name: planned!.volume, resourceId: null },
            ]);
            expect(await db.$count(resources)).toBe(before);
            expect((await listed()).map(({ volume }) => volume)).toContain(planned!.volume);
        });
    });
});
