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
            external: false,
            kind,
            volume,
            enabled: true,
            cron: "0 3 * * *",
            timeZone: "UTC",
            keepDays: 30,
            keep: {},
            nextAt: null,
            requested: false,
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
function answer<T extends { volumes: object[] } | ReturnType<typeof backups>>(value: T): Json {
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

/** A cluster's volumes, `count` of them, the first one failing and the second not backed up. */
const clusterBackups = (count: number, answered: number) => {
    const [backup] = backups("data", "volume").backups;

    return {
        buckets: [],
        former: [],
        volumes: Array.from({ length: count }, (_, index) => ({
            projectId: index % 2 ? ids.jobs : ids.shop,
            environmentId: index % 2 ? ids.jobs : ids.shop,
            resourceId: ids.api,
            resource: "api",
            type: "compose",
            project: index % 2 ? "Jobs" : "Shop",
            environment: "production",
            volume: `volume-${index}`,
            kind: "volume",
            unsupported: null,
            backup:
                index === 1
                    ? null
                    : { ...backup, problem: index ? null : "The bucket refused the upload" },
            previous: null,
            // Polled every two seconds, with a newer backup each time.
            running: index === 2,
            lastBackupAt: index === 1 ? null : minutesAgo(300),
            runs:
                index === 1
                    ? []
                    : [
                          {
                              id: index === 2 ? `2-run-${answered}` : `${index}-run`,
                              backupId: run.backupId,
                              status: index ? "completed" : "failed",
                              startedAt: minutesAgo(300),
                              finishedAt: minutesAgo(290),
                              addedBytes: 18_900_000,
                              error: index ? null : "AccessDenied",
                              expired: false,
                              count: 1,
                          },
                      ],
        })),
    };
};

test("a cluster's backups open from its clock, by project once there are many", async ({
    page,
}) => {
    let count = 3;
    let answered = 0;

    await routeRpc(page, "backups/list", (route) => {
        route.fulfill(200, answer(clusterBackups(count, ++answered)));
    });

    await page.goto(`/clusters/${ids.mainCluster}?tab=backups`);

    await page.getByRole("button", { name: /volume-0, .*: failed/u }).click();
    await expect(page.getByText("AccessDenied")).toBeVisible();
    await expect(page.getByText("The bucket refused the upload")).toBeVisible();
    await expect(page.getByRole("link", { name: "Logs" })).toHaveAttribute(
        "href",
        /node=[\w-]+%2Fvolume-0&tab=backups&backup=0-run/u,
    );

    await page.getByRole("button", { name: /volume-2, .*: backed up/u }).click();
    await page.getByRole("button", { name: "Restore", exact: true }).click();

    // Stays open when a newer backup takes that one's place in the list.
    const before = answered;
    await expect.poll(() => answered).toBeGreaterThan(before + 1);
    await expect(page.getByRole("dialog")).toContainText("volume-2");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Set up backups of api / volume-1" }).click();
    await expect(page.getByRole("dialog")).toContainText("Back up volume-1");

    count = 20;
    await page.goto(`/clusters/${ids.mainCluster}?tab=backups`);

    // Only what fails is listed under a closed project.
    await expect(page.getByRole("link", { name: "api / volume-0" })).toBeVisible();
    await expect(page.getByRole("link", { name: "api / volume-2", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Shop 10 volumes" }).click();
    await expect(page.getByRole("link", { name: "api / volume-2", exact: true })).toBeVisible();
});

test("a volume outside Clowder has its backups on the cluster page", async ({ page }) => {
    await routeRpc(page, ["backups/list", "backups/get", "backups/logs"], (route, path) => {
        const { volumes, ...rest } = clusterBackups(1, 0);

        const outside = {
            ...volumes[0]!,
            projectId: null,
            environmentId: null,
            resourceId: null,
            resource: "wiki",
            type: null,
            project: null,
            environment: null,
            volume: "wiki-uploads",
        };

        route.fulfill(
            200,
            path === "backups/list"
                ? answer({ ...rest, volumes: [...volumes, outside] })
                : path === "backups/get"
                  ? answer(backups("wiki-uploads", "volume"))
                  : { json: `${minutesAgo(1).toISOString()} Backing up wiki-uploads\n` },
        );
    });

    await page.goto(`/clusters/${ids.mainCluster}?tab=backups`);
    await expect(page.getByText(/^Outside Clowder · /u)).toBeVisible();
    await page.getByRole("button", { name: "wiki / wiki-uploads", exact: true }).click();

    const sheet = page.getByRole("dialog", { name: "wiki-uploads" });

    await expect(sheet.getByRole("button", { name: "Back up now" })).toBeVisible();

    await sheet.getByRole("button", { name: "Edit" }).click();
    await expect(page.getByText("Back up wiki-uploads", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await sheet.getByRole("button", { name: "Logs" }).last().click();
    await expect(page.getByText("Backing up wiki-uploads")).toBeVisible();

    // Back to the backups, then out.
    await page.keyboard.press("Escape");
    await expect(sheet.getByRole("button", { name: "Back up now" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
});
