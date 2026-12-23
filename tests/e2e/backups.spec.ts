import { RPCJsonSerializer } from "@orpc/client";
import { expect, test } from "@playwright/test";
import { ids, resourcePath, routeRpc, rpc, sql, type Json } from "./fixtures";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

const done = "e0000000-0000-4000-8000-000000000001";

const running = "e0000000-0000-4000-8000-000000000002";

const run = {
    backupId: "f0000000-0000-4000-8000-000000000001",
    trigger: "manual",
    kind: "snapshot",
    finishedAt: null,
    addedBytes: null,
    error: null,
};

/** A volume's or database's backups, one of them running, without an agent or a bucket. */
const backups = (volume: string, kind: "volume" | "postgres") => ({
    clusterId: ids.mainCluster,
    volume: { name: volume, dockerVolume: volume, kind, service: null, unsupported: null },
    buckets: [],
    backups: [
        {
            id: run.backupId,
            clusterId: ids.mainCluster,
            resourceId: ids.api,
            projectId: ids.shop,
            environmentId: ids.shop,
            bucketId: ids.api,
            bucket: "backups",
            kind,
            volume,
            enabled: true,
            cron: "0 3 * * *",
            timeZone: "UTC",
            keepDays: 30,
            keep: {},
            nextAt: null,
            pitr: false,
            storedBytes: 18_900_000,
            pitrFrom: null,
            pitrTo: null,
            problem: null,
            expiresAt: null,
            createdAt: minutesAgo(60),
        },
    ],
    runs: [
        { ...run, id: running, status: "running", startedAt: minutesAgo(1) },
        {
            ...run,
            id: done,
            status: "completed",
            startedAt: minutesAgo(30),
            finishedAt: minutesAgo(29),
            addedBytes: 18_900_000,
        },
    ],
    restores: [],
});

/** What the server would send, dates included. */
function answer(value: ReturnType<typeof backups>): Json {
    return JSON.parse(JSON.stringify(new RPCJsonSerializer().serializeJson(value)));
}

test("a volume's backup logs stack on its panel, and step back to it", async ({ page }) => {
    await page.goto("/projects");

    const { id } = await rpc(page, "resources/createResource", {
        projectId: ids.shop,
        name: "files",
        type: "compose",
    });

    await sql("UPDATE resources SET draft_spec = $2 WHERE id = $1", [
        id,
        "services:\n  files:\n    image: nginx:alpine\n    volumes:\n      - uploads:/data\nvolumes:\n  uploads:\n",
    ]);

    await routeRpc(page, ["backups/get", "backups/logs"], (route, path) => {
        route.fulfill(
            200,
            path === "backups/get"
                ? answer(backups("uploads", "volume"))
                : { json: `${minutesAgo(1).toISOString()} Backing up uploads\n` },
        );
    });

    await page.goto(
        `/projects/${ids.shop}/canvas?node=${encodeURIComponent(`${id}/uploads`)}&tab=backups`,
    );

    const panel = page.getByRole("complementary", { name: "uploads volume" });
    const logs = page.getByRole("complementary", { name: "Backup logs" });

    await panel.getByRole("button", { name: "Logs" }).last().click();
    await expect(logs.getByText("Backing up uploads")).toBeVisible();
    await expect(logs.getByText("Completed")).toBeVisible();
    await expect(logs.getByRole("button", { name: "Stop" })).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // A shared link opens the same logs.
    expect(new URL(page.url()).searchParams.get("backup")).toBe(done);
    await page.reload();
    await expect(logs.getByText("Backing up uploads")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(logs).toHaveCount(0);
    await expect(panel).toBeVisible();

    await panel.getByRole("button", { name: "Logs" }).first().click();
    await expect(logs.getByText("Running")).toBeVisible();
    await expect(logs.getByRole("button", { name: "Stop" })).toBeVisible();

    await page.goBack();
    await expect(logs).toHaveCount(0);
    await expect(panel).toBeVisible();
});

test("a database's backup logs stack on its panel", async ({ page }) => {
    await routeRpc(page, ["backups/get", "backups/logs"], (route, path) => {
        route.fulfill(
            200,
            path === "backups/get"
                ? answer(backups("data", "postgres"))
                : { json: `${minutesAgo(1).toISOString()} Backing up postgres\n` },
        );
    });

    await page.goto(`${resourcePath(ids.shop, ids.postgres, "backups")}&backup=${done}`);

    const logs = page.getByRole("complementary", { name: "Backup logs" });
    await expect(logs.getByText("Backing up postgres")).toBeVisible();
    await logs.getByRole("button", { name: "Close backup logs" }).click();
    await expect(logs).toHaveCount(0);
    await expect(page.getByRole("complementary", { name: "postgres details" })).toBeVisible();
});
