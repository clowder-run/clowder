import { expect, test, type Page } from "@playwright/test";
import { ids, routeRpc } from "./fixtures";

declare global {
    interface Window {
        historyWrites: number;
    }
}

const PAGE_SIZE = 200;

const DAY = 86_400_000;

/** One page of a stored search: newest first, sizeable JSON lines like a chatty service writes. */
function searchPage(newest: number) {
    return Array.from({ length: PAGE_SIZE }, (_, index) => ({
        // Search results carry nanosecond timestamps.
        timestamp: new Date(newest - index * 10).toISOString().replace("Z", "000000Z"),
        serviceId: "svc-api",
        serviceName: "api",
        message: JSON.stringify({
            level: index % 7 === 0 ? "error" : "info",
            msg: `request ${index} ${"payload ".repeat(150)}`,
        }),
        machine: "machine-1",
        container: "api-1",
        stream: "stdout",
    }));
}

/** Fails instead of hanging when the page's main thread is stuck. */
async function expectResponsive(page: Page) {
    const answered = await Promise.race([
        page.evaluate(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
    ]);

    expect(answered, "the page answers within 2 s").toBe(true);
}

const historyWrites = async (page: Page) => page.evaluate(() => window.historyWrites);

test("a stored search over a busy service stays responsive", async ({ page }) => {
    test.setTimeout(120_000);

    const end = Date.now();
    let pages = 0;

    // Stands in for a service that logs millions of lines a day: every page is full and has more.
    await routeRpc(page, ["resources/listLogServices", "resources/searchLogs"], (route, path) => {
        if (path === "resources/listLogServices") {
            route.fulfill(200, {
                json: {
                    services: [{ id: "svc-api", name: "api" }],
                    historyAvailable: true,
                    retentionDays: 7,
                },
            });

            return;
        }

        const newest = end - pages * PAGE_SIZE * 10;
        pages++;
        route.fulfill(200, { json: { logs: searchPage(newest), nextCursor: "more" } });
    });

    // Counts URL writes: a reactive loop shows up as an endless stream of them.
    await page.addInitScript(() => {
        window.historyWrites = 0;

        for (const method of ["pushState", "replaceState"] as const) {
            const original = history[method].bind(history);

            history[method] = (...args) => {
                window.historyWrites++;

                return original(...args);
            };
        }
    });

    const query = new URLSearchParams({
        clusters: ids.mainCluster,
        projects: ids.shop,
        resources: ids.api,
        logStart: new Date(end - DAY).toISOString(),
        logEnd: new Date(end).toISOString(),
    });

    await page.goto(`/observability/logs?${query}`);
    await expect(page.getByText(`${PAGE_SIZE} lines`)).toBeVisible();

    const settled = await historyWrites(page);
    await page.waitForTimeout(3_000);
    expect(await historyWrites(page), "URL writes while idle").toBe(settled);
    await expectResponsive(page);

    const loadOlder = page.getByRole("button", { name: "Load older" });

    for (let loaded = 2; loaded <= 25; loaded++) {
        await loadOlder.click();
        await expect(
            page.getByText(`${(loaded * PAGE_SIZE).toLocaleString("en-US")} lines`),
        ).toBeVisible();
    }

    await expectResponsive(page);

    // Reading older lines must not snap back to the newest one.
    const logs = page.getByRole("region", { name: "Resource logs" });
    await logs.evaluate((element) => (element.scrollTop = 0));
    await page.waitForTimeout(1_000);
    expect(await logs.evaluate((element) => element.scrollTop)).toBe(0);
    expect(await historyWrites(page), "URL writes after scrolling").toBeLessThan(settled + 5);
});

test("long log lines are never cut off, and the wrap setting is remembered", async ({ page }) => {
    const end = Date.now();

    await routeRpc(page, ["resources/listLogServices", "resources/searchLogs"], (route, path) => {
        route.fulfill(200, {
            json:
                path === "resources/listLogServices"
                    ? {
                          services: [{ id: "svc-api", name: "api" }],
                          historyAvailable: true,
                          retentionDays: 7,
                      }
                    : { logs: searchPage(end), nextCursor: null },
        });
    });

    const range = `logStart=${new Date(end - DAY).toISOString()}&logEnd=${new Date(end).toISOString()}`;
    const wrap = page.getByRole("button", { name: "Wrap log lines" });

    const sideways = (name: string) =>
        page
            .getByRole("region", { name, exact: true })
            .evaluate((element) => element.scrollWidth - element.clientWidth);

    await page.goto(`/projects/${ids.shop}/canvas?node=${ids.api}&${range}`);
    await page.getByRole("tab", { name: "Logs", exact: true }).click();
    await expect(page.getByText("request 0 payload")).toBeVisible();
    await expect(wrap).toHaveAttribute("aria-pressed", "true");
    expect(await sideways("Resource logs")).toBe(0);

    await wrap.click();
    await expect.poll(() => sideways("Resource logs")).toBeGreaterThan(1_000);

    // The column header follows the rows sideways.
    const data = page.getByRole("columnheader", { name: "Data" });
    const before = await data.evaluate((element) => element.getBoundingClientRect().left);

    await page
        .getByRole("region", { name: "Resource logs", exact: true })
        .evaluate((element) => (element.scrollLeft = 200));
    await expect
        .poll(() => data.evaluate((element) => element.getBoundingClientRect().left))
        .toBe(before - 200);

    // Another page's log view picks the setting up.
    await page.goto(
        `/observability/logs?clusters=${ids.mainCluster}&projects=${ids.shop}&resources=${ids.api}&${range}`,
    );
    await expect(page.getByText("request 0 payload")).toBeVisible();
    await expect(wrap).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => sideways("Resource logs")).toBeGreaterThan(1_000);

    // An opened line's details stay within the view instead of growing with the row.
    await page.getByText("request 12 payload").click();
    await expect(page.getByRole("button", { name: "Copy", exact: true })).toBeInViewport();
});
