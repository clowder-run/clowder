import { expect, test } from "@playwright/test";
import { ids, resetData, routeRpc, sql } from "./fixtures";

test("the page scrolls inside the shell and back restores the position", async ({ page }) => {
    // Short enough that the home page overflows.
    await page.setViewportSize({ width: 1280, height: 360 });
    await page.goto("/");

    // The project card; deployment rows name the project too.
    const shop = page.getByRole("main").getByRole("link", { name: "Shop", exact: true });

    await expect(shop).toBeVisible();

    const header = page.locator("main > header");
    const scroller = page.locator("main > header + div > div");
    const top = () => scroller.evaluate((node) => node.scrollTop);
    const headerBox = await header.boundingBox();

    await scroller.hover();
    await page.mouse.wheel(0, 60);
    await expect.poll(top).toBe(60);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await header.boundingBox()).toEqual(headerBox);

    // Its name ends in a count when other specs left unhealthy clusters behind.
    await page
        .getByRole("link", { name: /^Clusters/u })
        .first()
        .click();
    await page.waitForURL("**/clusters");
    await expect.poll(top).toBe(0);

    await page.goBack();
    await expect(shop).toBeVisible();
    await expect.poll(top).toBe(60);
});

test("back restores the position once a slow, uncached list arrives", async ({ page }) => {
    let hold = false;
    let release = () => {};

    const held = new Promise<void>((done) => (release = done));

    await routeRpc(page, "cluster/listClusters", (route) => {
        if (hold) void held.then(route.forward);
        else route.forward();
    });
    // Enough rows to scroll well past the loading placeholder.
    await sql(
        `INSERT INTO clusters (id, name, organization_id, sidecar_url, sidecar_token, created_at, updated_at)
         SELECT gen_random_uuid(), 'Scroll ' || n, organization_id, sidecar_url, sidecar_token, created_at, updated_at
         FROM clusters, generate_series(1, 22) n WHERE id = $1`,
        [ids.mainCluster],
    );

    try {
        const scroller = page.locator("main > header + div > div");
        const top = () => scroller.evaluate((node) => node.scrollTop);
        const rows = page.getByRole("row").filter({ hasText: "Scroll" });

        await page.goto("/clusters");
        await expect(rows.first()).toBeVisible();
        await scroller.evaluate((node) => node.scrollTo({ top: 600 }));
        await expect.poll(top).toBe(600);

        await page.getByRole("link", { name: "Projects", exact: true }).first().click();
        await page.waitForURL("**/projects");
        // A reload empties the query cache, so Back has to load the list again.
        await page.reload();
        await expect(page.getByRole("main").getByText("Shop", { exact: true })).toBeVisible();

        hold = true;
        await page.goBack();
        await page.waitForURL("**/clusters");
        await expect(page.getByRole("columnheader", { name: "Name" })).toBeVisible();
        await expect(rows).toHaveCount(0);
        expect(await top()).toBeLessThan(600);

        release();
        await expect(rows.first()).toBeVisible();
        await expect.poll(top).toBe(600);
    } finally {
        await sql("DELETE FROM clusters WHERE name LIKE 'Scroll %'");
    }
});

test("a project's sidebar starts collapsed and leaves the other pages' state alone", async ({
    page,
}) => {
    const sidebar = page.locator("[data-slot=sidebar]");
    const toggle = page.locator("main > header").getByRole("button", { name: "Toggle Sidebar" });

    await page.goto("/");
    await expect(sidebar).toHaveAttribute("data-state", "expanded");

    await page.goto(`/projects/${ids.shop}/canvas`);
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
    await toggle.click();
    await expect(sidebar).toHaveAttribute("data-state", "expanded");
    await toggle.click();
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");

    // The sidebar's edges, outside the logo. The tooltip must not take the click.
    for (const [x, y] of [
        [55, 32],
        [11, 11],
    ] as const) {
        await page.goto(`/projects/${ids.shop}/canvas`);
        await page.mouse.move(x, y);
        await expect(page.getByText("Back to app", { exact: true }).last()).toBeVisible();
        await page.mouse.down();
        await page.mouse.up();
        await page.waitForURL((url) => url.pathname === "/");
    }

    await expect(sidebar).toHaveAttribute("data-state", "expanded");

    // Collapsed elsewhere, then opened in a project: still collapsed after a reload.
    await toggle.click();
    await page.goto(`/projects/${ids.shop}/canvas`);
    await toggle.click();
    await expect(sidebar).toHaveAttribute("data-state", "expanded");
    await page.goto("/");
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
});

test("the sidebar's notifications list failed deployments and unreachable clusters", async ({
    page,
}) => {
    await resetData();
    await sql(
        `INSERT INTO deployments (id, cluster_id, resource_id, name, status, job_id, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, 'DeployResource', 'failed', 'e2e-notification', now(), now())`,
        [ids.mainCluster, ids.api],
    );

    const [lonely] = await sql<{ sidecar_url: string }>(
        "SELECT sidecar_url FROM clusters WHERE id = $1",
        [ids.lonelyCluster],
    );

    // Nothing listens there, so the worker's own check agrees with what is stored.
    await sql(
        `UPDATE clusters SET sidecar_url = 'http://127.0.0.1:1',
             health = jsonb_build_object('problem', 'unreachable', 'issues', '[]'::jsonb, 'at', '2026-01-01T00:00:00.000Z')
         WHERE id = $1`,
        [ids.lonelyCluster],
    );

    await sql(
        `INSERT INTO resolved_problems (id, cluster_id, problem, started_at, resolved_at)
         VALUES (gen_random_uuid(), $1, 'unreachable', now() - interval '5 minutes', now() - interval '1 minute')`,
        [ids.lonelyCluster],
    );

    try {
        // Not Home: the notifications are on every page. Other specs may have left unhealthy
        // clusters behind, so only the deployments have a known count.
        await page.goto("/projects");
        const sidebar = page.locator("[data-slot=sidebar]");

        await expect(
            sidebar.getByRole("link", { name: "Deployments 1 notification" }),
        ).toBeVisible();
        await expect(
            sidebar.getByRole("link", { name: /^Clusters \d+ notification/u }),
        ).toBeVisible();

        await sidebar.getByRole("button", { name: /^Notifications, \d+$/u }).click();
        await expect(page.getByRole("link", { name: "Lonely is unreachable" })).toBeVisible();
        await page.getByRole("tab", { name: "Resolved" }).click();
        await expect(page.getByRole("link", { name: /Lonely was unreachable/u })).toBeVisible();
        await page.getByRole("tab", { name: /^Now/u }).click();
        await page.getByRole("link", { name: "api failed to deploy" }).click();
        await expect(page).toHaveURL(new RegExp(`node=${ids.api}`, "u"));
        await expect(page.getByRole("link", { name: "api failed to deploy" })).toBeHidden();
    } finally {
        await sql("UPDATE clusters SET sidecar_url = $2, health = NULL WHERE id = $1", [
            ids.lonelyCluster,
            lonely!.sidecar_url,
        ]);
        await sql("DELETE FROM resolved_problems WHERE cluster_id = $1", [ids.lonelyCluster]);
        await resetData();
    }
});
