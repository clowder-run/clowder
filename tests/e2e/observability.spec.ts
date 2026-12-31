import { expect, test, type Page } from "@playwright/test";
import { MACHINE } from "./fake-sidecar";
import { ids, onRpcResponse, resetSidecar, rpc, sql } from "./fixtures";

const views = ["", "/health", "/http", "/dns", "/services"];

/** Opens a page and returns every failed request and uncaught error it caused. */
async function problemsOn(page: Page, path: string) {
    const problems: string[] = [];

    page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
    page.on("response", (response) => {
        if (response.status() >= 400)
            problems.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`);
    });
    // Queries run over the /rpc WebSocket, so their failures never show up as HTTP responses.
    onRpcResponse(page, (response) => {
        if (response.status >= 400) problems.push(`RPC ${response.status} ${response.path}`);
    });
    await page.goto(path);
    await expect(page.locator("[skullet-reveal][aria-busy]")).toHaveCount(0, { timeout: 15_000 });

    return problems;
}

/** A cluster on the fake sidecar whose monitoring stack is initialized and ready. */
async function monitoredCluster(page: Page) {
    // Another cluster's monitoring services on the shared fake would block this one.
    await resetSidecar();
    await page.goto("/observability");

    const { id } = await rpc(page, "cluster/createCluster", {
        name: `Monitored ${Date.now()}`,
        sidecarUrl: process.env.E2E_SIDECAR_URL!,
        sidecarToken: "e2e-token",
    });

    await rpc(page, "cluster/initializeCluster", {
        clusterId: id,
        configuration: { machine: MACHINE.name, retentionDays: 7 },
    });
    await expect
        .poll(
            async () =>
                (
                    await sql<{ status: string }>(
                        "SELECT initialization_status AS status FROM clusters WHERE id = $1",
                        [id],
                    )
                )[0]?.status,
            { timeout: 120_000 },
        )
        .toBe("ready");

    return id;
}

test("without a selection it opens on a cluster", async ({ page }) => {
    await page.goto("/observability");
    await expect(page.getByRole("button", { name: /^Clusters: \S/u })).toBeVisible();
});

test("a cluster without monitoring says how to start collecting", async ({ page }) => {
    await page.goto(`/observability?clusters=${ids.lonelyCluster}`);

    const notice = page
        .getByRole("alert")
        .filter({ hasText: "Initialize monitoring to collect metrics." });

    await expect(notice).toBeVisible();
    await notice.getByRole("link", { name: "Open cluster" }).click();
    await expect(page).toHaveURL(new RegExp(`/clusters/${ids.lonelyCluster}$`, "u"));
});

test.describe("with monitoring", () => {
    test.setTimeout(3 * 60_000);

    test("every view loads, empty, without errors", async ({ page }) => {
        const clusterId = await monitoredCluster(page);

        for (const view of views) {
            const problems = await problemsOn(page, `/observability${view}?clusters=${clusterId}`);
            expect(problems, view || "overview").toEqual([]);
            await expect(page.getByText("Initialize monitoring to collect metrics.")).toHaveCount(
                0,
            );
        }
    });

    test("the usage switch is remembered in a cookie", async ({ page }) => {
        const clusterId = await monitoredCluster(page);

        await page.goto(`/observability/machines?clusters=${clusterId}`);

        const numbers = page.getByRole("button", { name: "Numbers" });

        await numbers.click();
        await expect(numbers).toHaveAttribute("aria-pressed", "true");
        expect(
            (await page.context().cookies()).find((cookie) => cookie.name === "observability_usage")
                ?.value,
        ).toBe("absolute");

        await page.reload();
        await expect(page.getByRole("button", { name: "Numbers" })).toHaveAttribute(
            "aria-pressed",
            "true",
        );
    });

    test("the machine filter narrows the page to that machine", async ({ page }) => {
        const clusterId = await monitoredCluster(page);

        await page.goto(`/observability?clusters=${clusterId}`);
        await page.getByRole("combobox", { name: "Filter by machine" }).click();
        await page.getByRole("option", { name: new RegExp(MACHINE.name, "u") }).click();
        await expect(page).toHaveURL(/[?&]machine=/u);
    });

    test("zooming a chart reuses the metrics already loaded", async ({ page }) => {
        const clusterId = await monitoredCluster(page);
        const requests: string[] = [];

        await fetch(`${process.env.E2E_SIDECAR_URL}/__metrics`, {
            method: "POST",
            body: "clowder-monitoring-greptimedb",
        });
        onRpcResponse(page, ({ path }) => {
            if (path.endsWith("getObservabilityMetric")) requests.push(path);
        });

        for (const view of ["machines", "services"]) {
            // Paused, so no live refresh is mistaken for one the zoom caused.
            await page.goto(`/observability/${view}?clusters=${clusterId}&paused=true`);
            await expect(page.locator("[skullet-reveal][aria-busy]")).toHaveCount(0);

            const chart = page.locator("[role=presentation].h-40").first();
            await expect(chart.locator("svg, canvas").first()).toBeVisible();
            await page.waitForTimeout(1_000);
            expect(requests.length, view).toBeGreaterThan(0);
            requests.length = 0;

            const box = (await chart.boundingBox())!;
            const y = box.y + box.height / 2;
            await page.mouse.move(box.x + box.width * 0.4, y);
            await page.mouse.down();
            await page.mouse.move(box.x + box.width * 0.7, y, { steps: 5 });
            await page.mouse.up();

            await expect(page).toHaveURL(/[?&]from=\d+/u);
            await page.waitForTimeout(1_000);
            await expect(chart.locator("svg, canvas").first()).toBeVisible();
            expect(requests, view).toEqual([]);

            // A refresh still asks the server.
            await page.getByRole("button", { name: "Refresh metrics" }).click();
            await expect.poll(() => requests.length, { message: view }).toBeGreaterThan(0);
            requests.length = 0;
        }
    });

    test("the services table keeps every row while sorting, filtering and scrolling", async ({
        page,
    }) => {
        const clusterId = await monitoredCluster(page);
        const names = Array.from({ length: 60 }, (_, index) => `table-${index}`);
        const compose = `services:\n${names.map((name) => `  ${name}:\n    image: nginx\n`).join("")}`;

        const deployed = await fetch(
            `${process.env.E2E_SIDECAR_URL}/api/v1/services/deploy/compose`,
            {
                method: "POST",
                body: JSON.stringify({ compose: Buffer.from(compose).toString("base64") }),
            },
        );

        await deployed.text();
        await fetch(`${process.env.E2E_SIDECAR_URL}/__metrics`, {
            method: "POST",
            body: "table-30",
        });

        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        // Too short to fit the table below the charts.
        await page.setViewportSize({ width: 1280, height: 600 });
        await page.goto(`/observability/services?clusters=${clusterId}&grouped=true`);

        const table = page.getByRole("region", { name: "Services usage table" });
        const rows = table.locator("tbody tr");
        const filter = page.getByPlaceholder("Filter services…");

        await expect(rows.filter({ hasText: "table-" })).toHaveCount(names.length);

        // The wheel must move the page, not rows inside a table that is mostly off screen.
        await rows.first().hover();
        await page.mouse.wheel(0, 500);
        await expect
            .poll(() =>
                rows.evaluateAll(
                    (all) =>
                        all.filter((row) => {
                            const box = row.getBoundingClientRect();

                            const hit = document.elementFromPoint(
                                box.left + 20,
                                box.top + box.height / 2,
                            );

                            return hit !== null && row.contains(hit);
                        }).length,
                ),
            )
            .toBeGreaterThan(6);

        // Monitoring's own services link to their resource, the others don't.
        for (const column of ["Service", "Memory", "CPU"]) {
            await rows.last().scrollIntoViewIfNeeded();
            // The header stays on screen above the last rows.
            await expect(table.locator("thead")).toBeInViewport({ ratio: 1 });
            await table.getByRole("button", { name: column, exact: true }).click();
            // Sorting from the bottom of the list shows its new top.
            await expect(rows.first()).toBeInViewport({ ratio: 1 });
            await expect(table.getByRole("button", { name: "Net out" })).toBeInViewport({
                ratio: 1,
            });
            await filter.fill("table-3");
            await expect(rows).toHaveCount(11);
            await filter.fill("");
            await expect(rows.filter({ hasText: "table-" })).toHaveCount(names.length);
        }

        // A container's name finds the service it belongs to.
        await filter.fill("table-30-e2e");
        await expect(rows).toHaveCount(1);
        await table.getByRole("button", { name: "Show containers of table-30" }).click();
        await expect(rows.filter({ hasText: "table-30-e2e" })).toBeVisible();

        await filter.fill("");

        // Ungrouped, every container is a row of its own that still says its machine.
        await page.getByRole("switch", { name: "Grouped" }).click();

        const containers = page
            .getByRole("region", { name: "Containers usage table" })
            .locator("tbody tr");

        await expect(containers.filter({ hasText: /table-\d+-e2e/u })).toHaveCount(names.length);
        await expect(
            containers.filter({ hasText: "table-30-e2e" }).filter({ hasText: MACHINE.name }),
        ).toHaveCount(1);
        expect(errors).toEqual([]);
    });

    test("the machines page lists the machine's containers", async ({ page }) => {
        const clusterId = await monitoredCluster(page);

        await fetch(`${process.env.E2E_SIDECAR_URL}/__metrics`, {
            method: "POST",
            body: "clowder-monitoring-greptimedb",
        });
        await page.goto(`/observability/machines?clusters=${clusterId}`);

        const table = page.getByRole("region", { name: "Containers usage table" });
        const rows = table.locator("tbody tr");

        await expect(
            rows.filter({ hasText: "clowder-monitoring-greptimedb-e2e" }).filter({ hasText: "1%" }),
        ).toHaveCount(1);
        // The machine's own name would match every row.
        await page.getByPlaceholder("Filter containers…").fill(MACHINE.name);
        await expect(table.getByText("No containers match your search.")).toBeVisible();
        await page.getByPlaceholder("Filter containers…").fill("greptimedb");
        await expect(rows).toHaveCount(1);
        await expect(page).toHaveURL(/[?&]q=greptimedb/u);

        const container = rows.filter({ hasText: "clowder-monitoring-greptimedb-e2e" });

        await page.getByRole("switch", { name: "Grouped" }).click();
        await expect(page).toHaveURL(/[?&]grouped=true/u);
        await expect(container).toHaveCount(0);
        await table
            .getByRole("button", { name: "Show containers of clowder-monitoring-greptimedb" })
            .click();
        await expect(container).toHaveCount(1);
        // Every column's cell, or the values sit under the wrong headings.
        await expect(container.locator("td")).toHaveCount(await table.locator("thead th").count());

        await page.getByRole("switch", { name: "Grouped" }).click();
        await expect(rows).toHaveCount(1);
        await expect(container).toHaveCount(1);
    });

    test("the HTTP page switches one chart between its totals and filters by service", async ({
        page,
    }) => {
        const clusterId = await monitoredCluster(page);

        const compose = [
            "services:",
            ...["shop", "blog"].flatMap((name) => [
                `  ${name}:`,
                "    image: nginx",
                "    x-ports:",
                `      - ${name}.example.com:80/https`,
            ]),
        ].join("\n");

        const deployed = await fetch(
            `${process.env.E2E_SIDECAR_URL}/api/v1/services/deploy/compose`,
            {
                method: "POST",
                body: JSON.stringify({ compose: Buffer.from(compose).toString("base64") }),
            },
        );

        await deployed.text();
        await fetch(`${process.env.E2E_SIDECAR_URL}/__metrics`, { method: "POST", body: "shop" });
        expect(
            await problemsOn(page, `/observability/http?clusters=${clusterId}&paused=true`),
        ).toEqual([]);

        const errors = page.getByRole("tab", { name: "Server errors" });
        const latency = page.getByRole("tab", { name: "P95 latency" });
        const legend = page.getByRole("tabpanel");

        await expect(errors).toContainText("1%");
        // Half the requests are under 50 ms and the rest under 100.
        await expect(latency).toContainText("95 ms");
        await expect(legend).toContainText("2xx");
        await errors.click();
        await expect(page).toHaveURL(/[?&]metric=errors/u);
        await expect(legend).toContainText("4xx");
        await latency.click();
        await expect(legend).toContainText("p99");

        const countries = page.getByRole("list", { name: "Requests by country" });

        await expect(countries.getByRole("listitem").first()).toContainText("Romania");
        await expect(countries.getByRole("listitem").first()).toContainText("75%");

        const requests = page.getByRole("tab", { name: "Requests" });
        const all = await requests.textContent();

        await page.getByRole("button", { name: "shop shop.example.com" }).click();
        await expect(page).toHaveURL(/[?&]services=svc-shop/u);
        await expect(page.getByRole("row", { name: /blog\.example\.com/u })).toHaveCount(0);
        await expect(requests).not.toHaveText(all!);
    });

    test("a stack that stops answering is reported without breaking the page", async ({ page }) => {
        const clusterId = await monitoredCluster(page);
        await sql("UPDATE clusters SET sidecar_url = 'http://127.0.0.1:9' WHERE id = $1", [
            clusterId,
        ]);

        await page.goto(`/observability?clusters=${clusterId}`);
        await expect(
            page.getByText("Monitoring is unreachable. Other clusters remain available."),
        ).toBeVisible({ timeout: 45_000 });
    });
});
