import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { clusters, deploymentLogs, deployments } from "@clowder/db/schema/index";
import * as uncloud from "@clowder/uncloud";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { updateUncloud } from "../../packages/uncloud/src/update-uncloud";
import { UNCLOUD_VERSION } from "../../packages/uncloud/src/uncloud-version";
import { insertUserWithOrganization } from "../users";

type FakeMachine = {
    id: string;
    name: string;
    state: string;
    daemonVersion?: string;
    connected?: boolean;
};

let machines: FakeMachine[];

// The machines whose installer was started, in order.
let started: string[];

// The machine whose installer fails, and the one without the tools it needs.
let broken: string | null;

let bare: string | null;

// How many reads of the log fail first, like while the daemon restarts.
let drops: number;

// How many times a machine still shows as down first.
let restarting: number;

function ok<T>(data: T) {
    return { data, error: undefined, response: new Response(null, { status: 200 }) };
}

const exec = (stdout: string, exitCode = 0) =>
    ok({ exitCode, stdout, stderr: "", truncated: false });

// The sidecar as the job sees it: an installer that ran leaves its log and the new version behind.
const fakeClient = {
    GET: async (path: string) => {
        if (path !== "/api/v1/cluster/diagnostics") return ok({ items: machines });

        if (restarting-- > 0)
            return ok({ machines: machines.map((machine) => ({ ...machine, state: "Down" })) });

        return ok({ machines });
    },
    POST: async (
        _path: string,
        { params, body }: { params: { path: { id: string } }; body: { command: string[] } },
    ) => {
        const machine = machines.find(({ id }) => id === params.path.id)!;

        if (body.command[0] === "cat") {
            if (drops-- > 0) throw new Error("connection reset");

            if (machine.name === broken) return exec("Installing\nNo space left\nexit 1\n");
            machine.daemonVersion = UNCLOUD_VERSION;

            return exec("\u001b[1;32mInstalled\u001b[0m\nexit 0\n");
        }

        if (body.command.at(-1) === UNCLOUD_VERSION) started.push(machine.name);
        else if (machine.name === bare) return exec("", 127);

        return exec("");
    },
};

// SAFETY: the job only calls the methods above, with the paths they answer.
vi.spyOn(uncloud, "ucClient").mockReturnValue(
    fakeClient as typeof fakeClient & ReturnType<typeof uncloud.ucClient>,
);

describe("updating Uncloud (PostgreSQL)", () => {
    const databaseName = `clowder_update_test_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;
    let clusterId: string;

    beforeAll(async () => {
        process.env.APP_SECRET = "a-secure-test-encryption-key-32-characters";
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const organizationId = await insertUserWithOrganization(
            db,
            "updater",
            "Updater",
            "updater@example.test",
        );

        // SAFETY: router authorization reads only the identity and active organization.
        context = {
            db,
            session: { user: { id: "updater" }, session: { activeOrganizationId: organizationId } },
        } as Context;
        clusterId = randomUUID();
        await db.insert(clusters).values({
            id: clusterId,
            organizationId,
            name: "Edge",
            sidecarUrl: "https://93.184.216.34:51443",
            sidecarToken: "sidecar-token-0123456789",
        });
    }, 30_000);

    beforeEach(() => {
        machines = [
            { id: "1", name: "edge", state: "Up", daemonVersion: "0.20.0", connected: true },
            { id: "2", name: "worker", state: "Up", daemonVersion: "0.21.0" },
            { id: "3", name: "nightly", state: "Up", daemonVersion: "0.23.0-nightly-abc1234" },
        ];
        started = [];
        broken = null;
        bare = null;
        drops = 0;
        restarting = 0;
    });

    afterAll(async () => {
        await db?.$client.end();

        if (admin) {
            await admin.$client.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
            await admin.$client.end();
        }
    });

    const start = () => call(clusterRouter.updateUncloud, { clusterId }, { context });

    // Runs one attempt the way the worker does, then reads back where it left things.
    async function update() {
        const { deploymentId } = await start();

        await updateUncloud(db, deploymentId, new AbortController().signal, 1).catch(() => {});

        const [deployment] = await db
            .select()
            .from(deployments)
            .where(eq(deployments.id, deploymentId));

        const logs = await db
            .select({ text: deploymentLogs.text })
            .from(deploymentLogs)
            .where(eq(deploymentLogs.deploymentId, deploymentId))
            .orderBy(deploymentLogs.id);

        return { deployment: deployment!, logs: logs.map(({ text }) => text) };
    }

    it("updates older machines, the connected one last, through a dropped connection", async () => {
        drops = 2;

        const { deployment, logs } = await update();

        expect(deployment).toMatchObject({ name: "UpdateUncloud", status: "ready", error: null });
        expect(started).toEqual(["worker", "edge"]);
        expect(logs).toEqual([
            `Updating worker to Uncloud ${UNCLOUD_VERSION}...`,
            "Installed",
            `worker runs Uncloud ${UNCLOUD_VERSION}.`,
            `Updating edge to Uncloud ${UNCLOUD_VERSION}...`,
            "Installed",
            `edge runs Uncloud ${UNCLOUD_VERSION}.`,
        ]);

        // Nothing is left to do, and a newer version is never replaced.
        expect((await update()).deployment.status).toBe("ready");
        expect(started).toHaveLength(2);
    });

    it("picks up after an interrupted attempt left a machine restarting", async () => {
        const { deploymentId } = await start();

        await db
            .update(deployments)
            .set({ status: "running" })
            .where(eq(deployments.id, deploymentId));
        restarting = 2;
        await updateUncloud(db, deploymentId, new AbortController().signal, 1);

        const [deployment] = await db
            .select({ status: deployments.status })
            .from(deployments)
            .where(eq(deployments.id, deploymentId));

        expect(deployment!.status).toBe("ready");
        expect(started).toEqual(["worker", "edge"]);
    });

    it("stops at the first machine that fails, and says why", async () => {
        broken = "worker";

        const { deployment } = await update();

        expect(deployment).toMatchObject({
            status: "failed",
            error: "Updating worker failed: No space left",
        });
        expect(started).toEqual(["worker"]);
    });

    it("touches nothing unless every machine can be updated", async () => {
        bare = "edge";
        expect((await update()).deployment.error).toContain("Clowder can't update edge");

        machines[2]!.state = "Down";
        expect((await update()).deployment.error).toContain("Bring back or remove nightly");

        machines[2]!.state = "Up";
        machines[1]!.daemonVersion = "0.19.0";
        expect((await update()).deployment.error).toContain("from before 0.20.0");
        machines[1]!.daemonVersion = undefined;
        expect((await update()).deployment.error).toContain("by hand on worker");
        expect(started).toEqual([]);
    });

    it("runs alone: no second update, no machine added or removed, no deleted cluster", async () => {
        await start();

        const machineId = "ab".repeat(16);

        for (const attempt of [
            () => start(),
            () => call(clusterRouter.removeMachine, { clusterId, machineId }, { context }),
            () => call(clusterRouter.discardPendingMachine, { clusterId }, { context }),
            () => call(clusterRouter.deleteCluster, { clusterId }, { context }),
        ])
            await expect(attempt()).rejects.toMatchObject({
                code: "CONFLICT",
                message: expect.stringContaining("updated"),
            });
    });
});
