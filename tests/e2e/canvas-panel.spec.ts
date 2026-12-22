import { expect, test } from "@playwright/test";
import { ids, resourcePath, rpc } from "./fixtures";

test("the details panel's divider resizes, cancels, fills the canvas and closes it", async ({
    page,
}) => {
    await page.goto("/projects");

    const cluster = await rpc(page, "cluster/createCluster", {
        name: `Panel cluster ${Date.now()}`,
        sidecarUrl: process.env.E2E_SIDECAR_URL!,
        sidecarToken: "e2e-token",
    });

    const { id: projectId } = await rpc(page, "projects/createProject", {
        name: `Panel ${Date.now()}`,
        clusterId: cluster.id,
    });

    const { id } = await rpc(page, "resources/createResource", {
        projectId,
        name: "api",
        type: "compose",
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/projects/${projectId}/canvas?node=${id}`);

    const panel = page.getByRole("complementary", { name: "api details" });
    const divider = page.getByRole("separator", { name: "Resize details panel" });
    const width = async () => Math.round((await panel.boundingBox())?.width ?? 0);
    const left = async () => Math.round((await panel.boundingBox())?.x ?? 0);
    await expect.poll(width).toBe(904);

    const right = await panel.boundingBox().then((box) => box!.x + box!.width);

    const grab = async () => {
        const box = (await divider.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, 400);
        await page.mouse.down();
    };

    await grab();
    await page.mouse.move(right - 600, 400);
    await expect.poll(width).toBeLessThan(610);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(width).toBe(904);

    // Past the minimum it slides out, and comes back as long as the pointer holds it.
    await grab();
    await page.mouse.move(right - 200, 400);
    await expect.poll(left).toBeGreaterThanOrEqual(Math.round(right));
    await expect(divider).toHaveAttribute("aria-valuetext", "Closed");
    await expect(divider).toHaveAttribute("aria-valuenow", "0");
    await page.mouse.move(right - 600, 400);
    await expect.poll(left).toBeLessThan(right - 590);
    await page.mouse.up();
    // It's still sliding to the pointer, which holds the divider 2px outside the panel's edge.
    const chosen = 602;
    await expect.poll(width).toBe(chosen);

    await page.reload();
    await expect.poll(width).toBe(chosen);

    await divider.press("ArrowLeft");
    await expect.poll(width).toBe(chosen + 12);
    await divider.press("Home");
    await expect.poll(width).toBe(480);
    await divider.press("End");
    await expect(divider).toHaveAttribute("aria-valuetext", "Full width");
    await divider.dblclick();
    await expect.poll(width).toBe(904);

    await grab();
    await page.mouse.move(right - 200, 400);
    await page.mouse.up();
    await expect(panel).toHaveCount(0);
    await expect(page).not.toHaveURL(/node=/u);
});

test("phones scroll the panel's tabs to the active one and keep the names readable", async ({
    page,
}) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(resourcePath(ids.shop, ids.api, "settings"));

    const panel = page.getByRole("complementary", { name: "api details" });
    const settings = panel.getByRole("tab", { name: "Settings" });
    await expect(settings).toHaveAttribute("aria-selected", "true");
    await expect(settings).toBeInViewport({ ratio: 1 });

    const deployments = panel.getByRole("tab", { name: "Deployments" });
    await deployments.click();
    await expect(deployments).toBeInViewport({ ratio: 1 });

    // The metrics toolbar takes its own row instead of squeezing the project's name out.
    await page.goto(`/projects/${ids.shop}/metrics`);
    await expect(page.getByRole("button", { name: "Switch project" })).toHaveText("Shop");
    expect(
        await page
            .getByRole("button", { name: "Switch project" })
            .locator("span")
            .evaluate((name) => name.scrollWidth <= name.clientWidth),
    ).toBe(true);
});
