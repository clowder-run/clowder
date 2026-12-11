import { expect, test } from "@playwright/test";
import { ids } from "./fixtures";

test("the page scrolls inside the shell and back restores the position", async ({ page }) => {
    // Short enough that the home page overflows.
    await page.setViewportSize({ width: 1280, height: 360 });
    await page.goto("/");

    await expect(page.getByRole("main").getByText("Shop", { exact: true })).toBeVisible();

    const header = page.locator("main > header");
    const scroller = page.locator("main > header + div");
    const top = () => scroller.evaluate((node) => node.scrollTop);
    const headerBox = await header.boundingBox();

    await scroller.hover();
    await page.mouse.wheel(0, 60);
    await expect.poll(top).toBe(60);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await header.boundingBox()).toEqual(headerBox);

    await page.getByRole("link", { name: "Clusters", exact: true }).first().click();
    await page.waitForURL("**/clusters");
    await expect.poll(top).toBe(0);

    await page.goBack();
    await expect(page.getByRole("main").getByText("Shop", { exact: true })).toBeVisible();
    await expect.poll(top).toBe(60);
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

    await page.getByRole("link", { name: "Back to app" }).click();
    await expect(sidebar).toHaveAttribute("data-state", "expanded");

    // Collapsed elsewhere, then opened in a project: still collapsed after a reload.
    await toggle.click();
    await page.goto(`/projects/${ids.shop}/canvas`);
    await toggle.click();
    await expect(sidebar).toHaveAttribute("data-state", "expanded");
    await page.goto("/");
    await expect(sidebar).toHaveAttribute("data-state", "collapsed");
});
