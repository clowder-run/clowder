import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    clusters,
    deployments,
    member as members,
    memberGrants,
    projects,
} from "@clowder/db/schema/index";
import { dockerSize, parseDiskUsage } from "@clowder/uncloud/disk-usage";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { json } from "node:stream/consumers";
import { promisify } from "node:util";
import * as v from "valibot";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

const GB = 1e9;

const measured = `/dev/sda1 100000000000 75000000000 20000000000
--clowder--
40GB Images
1.5GB Containers
20GB Local Volumes
500MB Build Cache
--clowder--
1 3GB sha256:aaa postgres 18
0 10GB sha256:bbb ghcr.io/acme/app 1.0
0 2GB sha256:ccc  
0 1GB sha256:eee acme/old <none>
0 5GB sha256:ddd clowder.internal/shop-x1/web abc123
--clowder--
0B empty
15GB shop_data
5GB blog_data
`;

describe("reading Docker's answer", () => {
    it("adds it up, and leaves the images Clowder built out of the unused ones", () => {
        const { usage, unused } = parseDiskUsage(measured);

        expect(usage).toEqual({
            total: 100 * GB,
            free: 20 * GB,
            images: 40 * GB,
            containers: 1.5 * GB,
            volumes: 20 * GB,
            buildCache: 0.5 * GB,
            // The 5 GB reserved for root are nobody's.
            other: 13 * GB,
            unusedImages: { count: 3, size: 13 * GB },
            keptImages: 5 * GB,
            largestVolumes: [
                { name: "shop_data", size: 15 * GB },
                { name: "blog_data", size: 5 * GB },
                { name: "empty", size: 0 },
            ],
        });
        // One without a name can only go by its ID.
        expect(unused).toEqual(["ghcr.io/acme/app:1.0", "sha256:ccc", "sha256:eee"]);
    });

    it("reads Docker's units", () => {
        expect(["0B", "96.44kB", "6.723MB", "1.791GB", "2TB", "?"].map(dockerSize)).toEqual([
            0, 96_440, 6_723_000, 1_791_000_000, 2e12, 0,
        ]);
    });
});

describe("a machine's disk", () => {
    const databaseName = `clowder_disk_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    const input = { clusterId, machineId: "ab".repeat(16) };
    const commands: string[][] = [];
    let real = false;
    /** Whether Docker refuses to remove an image. */
    let refused = false;
    let removed = false;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let owner: Context;
    let member: Context;

    const sidecar = createServer(async (request, response) => {
        const { command } = v.parse(
            v.object({ command: v.array(v.string()) }),
            await json(request),
        );

        commands.push(command);

        const stdout =
            real && command[0] === "sh"
                ? (await promisify(execFile)(command[0], command.slice(1))).stdout
                : removed
                  ? measured.replaceAll(/^0 .*(?:app|ccc|eee).*\n/gmu, "")
                  : measured;

        if (command[0] === "docker") removed = !refused;

        const failed = command[0] === "docker" && refused;

        response.writeHead(200, { "content-type": "application/json" });
        response.end(
            JSON.stringify({
                exitCode: failed ? 1 : 0,
                stdout,
                stderr: failed ? "Error: conflict: image is being used\nmore" : "",
                truncated: false,
            }),
        );
    });

    const signedIn = (userId: string, organizationId: string) =>
        // SAFETY: authorization only reads identity and active organization.
        ({
            db,
            session: {
                user: { id: userId },
                session: { activeOrganizationId: organizationId },
            },
        }) as Context;

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        sidecar.listen(0, "127.0.0.1");
        await once(sidecar, "listening");
        // SAFETY: a server listening on a TCP port has an AddressInfo address.
        const { port } = sidecar.address() as AddressInfo;

        const organizationId = await insertUserWithOrganization(db, "owner", "Owner", "o@x.test");
        await insertUserWithOrganization(db, "ana", "Ana", "ana@x.test");

        await db.insert(clusters).values({
            id: clusterId,
            name: "prod",
            organizationId,
            sidecarUrl: `http://127.0.0.1:${port}`,
            sidecarToken: "token",
        });
        await db.insert(projects).values({ id: projectId, name: "Shop", clusterId });

        const memberId = randomUUID();
        await db.insert(members).values({
            id: memberId,
            organizationId,
            userId: "ana",
            role: "member",
            createdAt: new Date(),
        });
        // Joining comes with a grant for everything.
        await db.delete(memberGrants);
        await db.insert(memberGrants).values([
            { memberId, permissions: { clusters: ["read"] } },
            { memberId, permissions: { volumes: ["read"] }, projectId },
        ]);

        owner = signedIn("owner", organizationId);
        member = signedIn("ana", organizationId);
    }, 60_000);

    afterAll(async () => {
        sidecar.close();
        await db?.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin.$client.end();
        vi.unstubAllEnvs();
    });

    beforeEach(() => {
        commands.length = 0;
        real = false;
        refused = false;
        removed = false;
    });

    it("measures with commands this machine's Docker understands", async () => {
        real = true;

        const usage = await call(clusterRouter.getMachineDiskUsage, input, { context: owner });

        expect(usage.total).toBeGreaterThan(0);
        expect(usage.free).toBeLessThanOrEqual(usage.total);
        // The tests' own Postgres runs from one.
        expect(usage.images).toBeGreaterThan(0);
    }, 90_000);

    it("names volumes only to who may see every project's", async () => {
        const seen = (context: Context) =>
            call(clusterRouter.getMachineDiskUsage, input, { context });

        expect((await seen(owner)).largestVolumes).toHaveLength(3);
        await expect(seen(member)).resolves.toMatchObject({
            volumes: 20 * GB,
            largestVolumes: [],
        });
    });

    it("removes unused images without force", async () => {
        const usage = await call(clusterRouter.removeUnusedImages, input, { context: owner });

        expect(usage.unusedImages.count).toBe(0);
        expect(commands.map(([program]) => program)).toEqual(["sh", "docker", "sh"]);
        expect(commands[1]).toEqual([
            "docker",
            "image",
            "rm",
            "--",
            "ghcr.io/acme/app:1.0",
            "sha256:ccc",
            "sha256:eee",
        ]);
        await expect(
            call(clusterRouter.removeUnusedImages, input, { context: member }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("says when Docker refused", async () => {
        refused = true;

        await expect(
            call(clusterRouter.removeUnusedImages, input, { context: owner }),
        ).rejects.toThrow(
            "3 of 3 images couldn't be removed: Error: conflict: image is being used",
        );
    });

    it("refuses while anything deploys, which pulls an image before using it", async () => {
        const isRefused = () =>
            expect(
                call(clusterRouter.removeUnusedImages, input, { context: owner }),
            ).rejects.toMatchObject({ code: "CONFLICT" });

        const id = randomUUID();
        await db
            .insert(deployments)
            .values({ id, jobId: id, clusterId, name: "ProvisionSandbox", status: "running" });
        await isRefused();
        await db.update(deployments).set({ status: "ready" });

        // What a deployment holds, before its row says it's running.
        const lock = await db.$client.connect();

        try {
            await lock.query("SELECT pg_advisory_lock_shared(hashtextextended($1, 0))", [
                `stoat:resource-deploy:${clusterId}`,
            ]);
            await isRefused();
        } finally {
            lock.release(true);
        }

        expect(commands).toEqual([]);
    });
});
