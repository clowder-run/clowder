import { expect, test, type Page } from "@playwright/test";
import { clusters as clustersTable } from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";
import { MACHINE, SIDECAR_DOMAIN } from "./fake-sidecar";
import { e2eDb, ids, receivedComposes, resetSidecar, rpc, sql, hold } from "./fixtures";

const dialog = (page: Page) => page.getByRole("dialog").or(page.getByRole("alertdialog"));

const row = (page: Page, name: string) => page.getByRole("row").filter({ hasText: name });

const breadcrumb = (page: Page) => page.getByRole("navigation", { name: "breadcrumb" });

const domainCard = (page: Page) =>
    page
        .locator("[data-slot=frame]")
        .filter({ has: page.locator("[data-slot=frame-panel-title]", { hasText: /^Domain$/u }) });

// The heatmap and the projects table list machine names too. The title counts the machines.
const machineRow = (page: Page, name: string) =>
    page
        .locator("[data-slot=frame]")
        .filter({
            has: page.locator("[data-slot=frame-panel-title]", { hasText: /^Machines \d+$/u }),
        })
        .getByRole("row")
        .filter({ hasText: name });

/** Opens the delete confirmation from a cluster row's actions menu. */
async function askDelete(page: Page, name: string) {
    await row(page, name)
        .getByRole("button", { name: `Actions for ${name}` })
        .click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
}

/** A machine the fake sidecar reports next to MACHINE until it's removed or reset. */
const WORKER = { id: "0f".repeat(16), name: "e2e-worker", state: "Down" };

async function addWorker() {
    await fetch(`${process.env.E2E_SIDECAR_URL}/__machines`, {
        method: "POST",
        body: JSON.stringify(WORKER),
    });
}

// Nothing listens on port 9 (discard) of the fake sidecar's host.
const unreachableSidecarUrl = () => `http://${new URL(process.env.E2E_SIDECAR_URL!).hostname}:9`;

let clusters = 0;

/** A cluster on the fake sidecar with a name no other test uses. */
async function createCluster(page: Page, sidecarUrl = process.env.E2E_SIDECAR_URL!) {
    clusters += 1;
    const name = `Cluster ${Date.now()}-${clusters}`;

    const { id } = await rpc(page, "cluster/createCluster", {
        name,
        sidecarUrl,
        sidecarToken: "e2e-token",
    });

    return { id, name };
}

/** A cluster whose sidecar became unreachable after it was connected. */
async function createUnreachableCluster(page: Page) {
    const cluster = await createCluster(page);

    await sql("UPDATE clusters SET sidecar_url = $1 WHERE id = $2", [
        unreachableSidecarUrl(),
        cluster.id,
    ]);

    return cluster;
}

test.beforeEach(async () => {
    await resetSidecar();
});

test("an admin creates a cluster in a dialog, sees it healthy, and deletes it", async ({
    page,
}) => {
    const name = `Created ${Date.now()}`;
    await page.goto("/clusters");
    await page.getByRole("button", { name: "Add cluster" }).click();
    await page.getByRole("radio", { name: "Existing Uncloud" }).click();

    const create = dialog(page);
    await expect(create.getByRole("button", { name: "Connect cluster" })).toBeDisabled();
    await create.getByLabel("Name").fill(name);
    await create.getByLabel("Sidecar URL").fill(process.env.E2E_SIDECAR_URL!);
    await create.getByLabel("Sidecar token").fill("e2e-token");
    await create.getByRole("button", { name: "Connect cluster" }).click();
    await expect(create).toHaveCount(0);

    await expect(row(page, name)).toContainText("Healthy");
    await expect(row(page, name)).toContainText("0");

    // The token never comes back to the browser.
    const listing = await page.request.post("/rpc/api/cluster/listClusters", {
        data: {},
        headers: { origin: process.env.E2E_BASE_URL! },
    });

    expect(await listing.text()).not.toContain("e2e-token");

    await row(page, name).getByRole("link", { name }).click();
    await expect(breadcrumb(page)).toContainText(name);
    await expect(page.getByText(MACHINE.name).first()).toBeVisible();

    await page.goto("/clusters");
    await askDelete(page, name);
    await expect(dialog(page)).toContainText(`Delete ${name}?`);
    const confirm = dialog(page).getByRole("button", { name: "Hold to delete cluster" });
    // Neither a click nor a tap on a key is enough.
    await confirm.click();
    await confirm.press("Enter");
    await confirm.press("Space");
    await page.waitForTimeout(hold.delay);
    await expect(dialog(page)).toBeVisible();
    // Nor is a finger that slides off.
    const box = (await confirm.boundingBox())!;
    const touch = await page.context().newCDPSession(page);
    const finger = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [finger] });
    await touch.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ ...finger, y: finger.y - 100 }],
    });
    await page.waitForTimeout(hold.delay);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(dialog(page)).toBeVisible();
    await confirm.press("Enter", hold);
    // The modal hides the table from the accessibility tree, so wait for it to close first.
    await expect(dialog(page)).toHaveCount(0);
    await expect(row(page, name)).toHaveCount(0);
    expect(await sql("SELECT id FROM clusters WHERE name = $1", [name])).toEqual([]);
});

test("an admin sets up a server over SSH, follows it on its deployment page, retries, and deletes the cluster", async ({
    page,
}) => {
    test.setTimeout(3 * 60_000);
    const name = `Server ${Date.now()}`;
    await page.goto("/clusters");
    await page.getByRole("button", { name: "Add cluster" }).click();
    await page.getByRole("radio", { name: "New server" }).click();

    const create = dialog(page);
    await create.getByLabel("Name").fill(name);
    // .invalid names never resolve, so the setup fails without touching a real server.
    await create.getByLabel("Server address").fill("server.invalid");
    await create
        .getByRole("checkbox", { name: "Share Caddy's certificates across machines" })
        .check();
    await create.getByRole("button", { name: "Continue" }).click();

    const setup = page.getByRole("dialog", { name: new RegExp(name) });
    await expect(setup.getByRole("textbox", { name: "Public key" })).toHaveValue(
        /^ssh-ed25519 \S+ clowder-/,
    );
    await expect(setup.getByRole("textbox", { name: "Or run this on the server" })).toHaveValue(
        /authorized_keys$/,
    );

    const clusterId = new URL(page.url()).searchParams.get("clusterId") ?? "";

    expect(
        await sql("SELECT provisioning->>'caddyStorage' AS storage FROM clusters WHERE id = $1", [
            clusterId,
        ]),
    ).toEqual([{ storage: "true" }]);

    // The private keys never reach the browser.
    const headers = { origin: process.env.E2E_BASE_URL! };

    for (const [path, data] of [
        ["listClusters", {}],
        ["getProvisioning", { clusterId }],
    ] as const) {
        const response = await page.request.post(`/rpc/api/cluster/${path}`, { data, headers });
        const body = await response.text();

        expect(response.ok()).toBe(true);
        expect(body).not.toContain("PRIVATE KEY");
        expect(body).not.toContain("enc:v1:");
    }

    // Setup is followed on its deployment page.
    await setup.getByRole("button", { name: "Start setup" }).click();
    await expect(page).toHaveURL(/\/deployments\//u);
    const firstAttempt = page.url();
    const status = page.getByRole("status").first();

    await expect(status).toHaveText("Failed", { timeout: 45_000 });
    await expect(page.getByRole("region", { name: "Condensed deployment logs" })).not.toBeEmpty();

    // .invalid never connects, so nothing was created on the server and retrying needs no reset.
    await page.getByRole("button", { name: "Retry setup" }).click();
    await expect(page).not.toHaveURL(firstAttempt);
    await expect(status).toHaveText("Failed", { timeout: 45_000 });

    // A half-created cluster whose attempts were deleted still retries, after confirming the reset.
    await sql(
        `UPDATE clusters SET provisioning = jsonb_set(provisioning, '{initState}', '"partial"') WHERE id = $1`,
        [clusterId],
    );
    await sql("DELETE FROM deployments WHERE cluster_id = $1", [clusterId]);
    await page.goto("/clusters");
    await row(page, name).getByRole("button", { name, exact: true }).click();
    await setup.getByRole("button", { name: "Start setup" }).click();
    await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Reset and retry" })
        .click(hold);
    await expect(page).toHaveURL(/\/deployments\//u);
    await expect(status).toHaveText("Failed", { timeout: 45_000 });

    await page.goto("/clusters");
    await expect(row(page, name)).toContainText("Failed");
    await askDelete(page, name);
    await dialog(page).getByRole("button", { name: "Delete" }).click(hold);
    await expect(dialog(page)).toHaveCount(0);
    await expect(row(page, name)).toHaveCount(0);
    expect(await sql("SELECT id FROM clusters WHERE name = $1", [name])).toEqual([]);
});

test("an admin adds a machine in a dialog, follows it on its deployment page, retries, and discards it", async ({
    page,
}) => {
    test.setTimeout(3 * 60_000);
    const { id } = await createCluster(page);
    await page.goto(`/clusters/${id}`);
    await page.getByRole("button", { name: "Add machine" }).click();

    const add = page.getByRole("dialog", { name: "Add machine" });
    await expect(add.getByRole("button", { name: "Continue" })).toBeDisabled();
    // .invalid names never resolve, so adding fails without touching a real server.
    await add.getByLabel("Server address").fill("worker.invalid");
    await add.getByLabel("Machine name").fill("Worker-2");
    await add.getByRole("button", { name: "Continue" }).click();

    await expect(add.getByRole("textbox", { name: "Public key" })).toHaveValue(
        /^ssh-ed25519 \S+ clowder-/,
    );
    await expect(add.getByRole("textbox", { name: "Or run this on the server" })).toHaveValue(
        /authorized_keys$/,
    );
    expect(
        await sql("SELECT pending_machine->>'name' AS name FROM clusters WHERE id = $1", [id]),
    ).toEqual([{ name: "worker-2" }]);

    // The private key never reaches the browser.
    const pending = await page.request.post("/rpc/api/cluster/getPendingMachine", {
        data: { clusterId: id },
        headers: { origin: process.env.E2E_BASE_URL! },
    });

    const body = await pending.text();

    expect(pending.ok()).toBe(true);
    expect(body).not.toContain("PRIVATE KEY");
    expect(body).not.toContain("enc:v1:");

    // Adding is followed on its deployment page.
    await add.getByRole("button", { name: "Add machine" }).click();
    await expect(page).toHaveURL(/\/deployments\//u);
    await expect(page.getByRole("heading", { name: "New machine" })).toBeVisible();
    const firstAttempt = page.url();
    const status = page.getByRole("status").first();

    await expect(status).toHaveText("Failed", { timeout: 45_000 });
    await expect(page.getByText(/resolve worker\.invalid/u).first()).toBeVisible();

    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page).not.toHaveURL(firstAttempt);
    await expect(status).toHaveText("Failed", { timeout: 45_000 });

    // The dialog picks the server up again, and discarding it deletes its key.
    await page.goto(`/clusters/${id}?dialog=add-machine`);
    await expect(add).toContainText("The last attempt failed.");
    await add.getByRole("button", { name: "Discard" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click(hold);
    await expect(add.getByLabel("Server address")).toBeVisible();
    expect(
        await sql(
            "SELECT pending_machine IS NULL AND pending_machine_key IS NULL AS gone FROM clusters WHERE id = $1",
            [id],
        ),
    ).toEqual([{ gone: true }]);
});

test("an admin removes a machine, but not the one Clowder connects through", async ({ page }) => {
    await addWorker();
    const { id } = await createCluster(page);
    await page.goto(`/clusters/${id}`);

    await expect(machineRow(page, MACHINE.name)).toContainText("Debian 13, amd64");
    await page.getByRole("button", { name: `Actions for ${MACHINE.name}` }).click();
    await expect(page.getByRole("menuitem", { name: "Remove machine" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Details" }).click();
    await expect(dialog(page)).toContainText("Clowder connects through this machine");
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);

    await machineRow(page, WORKER.name)
        .getByRole("button", { name: `Actions for ${WORKER.name}` })
        .click();
    await page.getByRole("menuitem", { name: "Remove machine" }).click();

    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText(`${WORKER.name} is down`);
    await confirm.getByRole("button", { name: "Remove machine" }).click(hold);

    await expect(confirm).toBeHidden();
    await expect(page.getByText(`Removed ${WORKER.name}`)).toBeVisible();
    await expect(machineRow(page, WORKER.name)).toHaveCount(0);
    await expect(page).not.toHaveURL(/machine=/u);
});

test("an admin replaces the cluster's domain with their own, then removes it", async ({ page }) => {
    const { id } = await createCluster(page);
    await page.goto(`/clusters/${id}`);
    // The overview's list goes to the top of the tab that manages it. On a phone it's far down.
    await page.setViewportSize({ width: 390, height: 600 });
    await page.getByRole("link", { name: `Domain ${SIDECAR_DOMAIN}` }).click();
    await expect(page).toHaveURL(/tab=settings/u);
    await expect(page.getByRole("tab", { name: "Settings" })).toBeInViewport();
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(domainCard(page)).toContainText(SIDECAR_DOMAIN);
    await expect(domainCard(page)).toContainText("Uncloud DNS");

    await domainCard(page).getByRole("button", { name: "Change" }).click();
    const edit = page.getByRole("dialog", { name: "Cluster domain" });
    await edit.getByLabel("Domain").fill("Apps.Example.com");
    await edit.getByRole("button", { name: "Save domain" }).click();

    // Giving up the reserved domain is permanent, so it needs its own confirmation.
    const release = page.getByRole("alertdialog");
    await expect(release).toContainText(`Release ${SIDECAR_DOMAIN}?`);
    await release.getByRole("button", { name: "Release and save" }).click(hold);
    await expect(dialog(page)).toHaveCount(0);
    await expect(domainCard(page)).toContainText("Your DNS");
    await expect(domainCard(page)).toContainText("*.apps.example.com");

    await domainCard(page).getByRole("button", { name: "Remove domain" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove domain" }).click(hold);
    await expect(dialog(page)).toHaveCount(0);
    await expect(domainCard(page)).toContainText("Not set");
    await resetSidecar();
});

test("searching narrows the list", async ({ page }) => {
    await page.goto("/clusters");
    await page.getByLabel("Search clusters").fill("lonel");
    await expect(page).toHaveURL(/q=lonel/u);
    await expect(page.getByRole("link", { name: "Lonely" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Main" })).toHaveCount(0);

    await page.getByLabel("Search clusters").fill("nothing-matches-this");
    await expect(page.getByText("No matching clusters")).toBeVisible();
});

test("deleting a cluster removes its projects", async ({ page }) => {
    await page.goto("/clusters");
    const cluster = await createCluster(page);
    await rpc(page, "projects/createProject", { name: "Doomed", clusterId: cluster.id });
    await page.reload();

    await expect(row(page, cluster.name)).toContainText("1");
    await askDelete(page, cluster.name);
    await expect(dialog(page)).toContainText("and its project");
    await dialog(page).getByRole("button", { name: "Delete" }).click(hold);

    await expect(dialog(page)).toHaveCount(0);
    await expect(row(page, cluster.name)).toHaveCount(0);
    expect(await sql("SELECT id FROM projects WHERE cluster_id = $1", [cluster.id])).toEqual([]);
});

test("a cluster whose projects hold buckets is kept", async ({ page }) => {
    await page.goto("/clusters");
    await askDelete(page, "Main");
    await dialog(page).getByRole("button", { name: "Delete" }).click(hold);

    await expect(dialog(page)).toContainText("Delete the S3 buckets");
    expect(await sql("SELECT id FROM clusters WHERE id = $1", [ids.mainCluster])).toHaveLength(1);
});

test("an unreachable sidecar shows as unknown instead of breaking the page", async ({ page }) => {
    await page.goto("/clusters");
    const cluster = await createUnreachableCluster(page);
    await page.reload();

    await expect(row(page, cluster.name)).toContainText("Unknown");
    await page.goto(`/clusters/${cluster.id}`);
    await expect(page.getByText("Diagnostics unavailable")).toBeVisible();

    // The home page checks each cluster's health; an unreachable one is no server error.
    const health = await page.request.post("/rpc/api/cluster/healthz", {
        data: { clusterId: cluster.id },
        headers: { origin: process.env.E2E_BASE_URL! },
    });

    expect(health.ok()).toBe(true);

    // Repairing the URL through the dialog restores diagnostics; a new URL needs the token again.
    await page.getByRole("button", { name: "Edit sidecar" }).first().click();
    const edit = dialog(page);
    await expect(edit.getByLabel("Sidecar URL")).toHaveValue(unreachableSidecarUrl());
    await edit.getByLabel("Sidecar URL").fill(process.env.E2E_SIDECAR_URL!);
    await expect(edit.getByRole("button", { name: "Save connection" })).toBeDisabled();
    await edit.getByLabel("Sidecar token").fill("e2e-token");
    await edit.getByRole("button", { name: "Save connection" }).click();

    await expect(edit).toHaveCount(0);
    await expect(page.getByText("Diagnostics unavailable")).toHaveCount(0);
    await expect(page.getByText("Healthy")).toBeVisible();

    const [saved] = await e2eDb()
        .select({
            sidecarUrl: clustersTable.sidecarUrl,
            sidecarToken: clustersTable.sidecarToken,
        })
        .from(clustersTable)
        .where(eq(clustersTable.id, cluster.id));

    expect(saved).toEqual({
        sidecarUrl: process.env.E2E_SIDECAR_URL!,
        sidecarToken: "e2e-token",
    });
});

test("switching a builder's tab closes the open deployment", async ({ page }) => {
    await page.goto("/clusters");
    const cluster = await createCluster(page);

    const builder = await rpc(page, "cluster/createBuilder", {
        clusterId: cluster.id,
        name: "builder",
        machine: MACHINE.name,
        cacheGb: 10,
    });

    const service = `/clusters/${cluster.id}/services/${builder.id}`;
    const sections = page.getByRole("tablist", { name: "builder sections" });
    const close = page.getByRole("button", { name: "Close deployment" });

    await page.goto(service);
    await page.getByRole("button", { name: /^View logs for /u }).click();
    await expect(close).toBeVisible();
    // The deployment's own header and tabs replace the service's.
    await expect(sections).toHaveCount(0);

    await close.click();
    await expect(close).toHaveCount(0);
    await sections.getByRole("tab", { name: "Compose" }).click();
    await expect(page.locator(".cm-content")).toContainText("moby/buildkit");
    await expect(page).toHaveURL(`${service}?tab=compose`);

    // Closing and changing tab are one step back each.
    await page.goBack();
    await expect(sections).toBeVisible();
    await page.goBack();
    await expect(close).toBeVisible();
});

test.describe("monitoring", () => {
    test.setTimeout(3 * 60_000);

    test("initializing deploys the stack and becomes ready", async ({ page }) => {
        await page.goto("/clusters");
        const cluster = await createCluster(page);
        await page.goto(`/clusters/${cluster.id}`);

        await page.getByRole("link", { name: "Initialize monitoring" }).click();
        const init = dialog(page);
        await init.getByRole("combobox", { name: "Select deployment machine" }).click();
        await page.getByRole("option", { name: new RegExp(MACHINE.name, "u") }).click();
        await init.getByLabel("Retention period").fill("14");
        await init.getByRole("button", { name: "Initialize monitoring" }).click();

        // The initialization's own deployment page follows it to the end.
        await expect(page.getByRole("heading", { name: "Cluster initialization" })).toBeVisible();
        await expect(page.getByRole("status").first()).toHaveText("Ready", { timeout: 120_000 });
        await expect(page.getByText("Ingestion verified on 1 machine(s)")).toBeVisible();

        // Its machines show usage now instead of the offer to set it up.
        await page.goto(`/clusters/${cluster.id}`);
        await expect(page.getByRole("columnheader", { name: "Memory" }).first()).toBeVisible();
        await expect(page.getByText("Monitoring isn't set up")).toHaveCount(0);

        await page.getByRole("tab", { name: "Settings" }).click();
        await expect(page.getByText(/^Initialized /u)).toBeVisible();
        await expect(page.getByText("14 days")).toBeVisible();
        await expect(page.getByRole("link", { name: "Inspect", exact: true })).toHaveAttribute(
            "href",
            new RegExp(`^/clusters/${cluster.id}/services/`, "u"),
        );

        // GreptimeDB first, on its own; then the whole stack with the collectors.
        const composes = await receivedComposes();
        expect(composes).toHaveLength(2);
        expect(composes[1]).toContain("alloy");

        const [row] = await sql<{ status: string }>(
            "SELECT initialization_status AS status FROM clusters WHERE id = $1",
            [cluster.id],
        );

        expect(row?.status).toBe("ready");
    });

    test("a sidecar that cannot be reached explains why it cannot initialize", async ({ page }) => {
        await page.goto("/clusters");
        const cluster = await createUnreachableCluster(page);
        await page.goto(`/clusters/${cluster.id}`);
        await page.getByRole("button", { name: "Cluster actions" }).click();
        await page.getByRole("menuitem", { name: "Initialize monitoring" }).click();

        await expect(dialog(page).getByRole("alert")).toBeVisible();
        await expect(
            dialog(page).getByRole("button", { name: "Initialize monitoring" }),
        ).toHaveCount(0);
    });
});

test("a machine's disk usage opens from its menu and cleans up unused images", async ({ page }) => {
    // The other fake machine's ID isn't one Uncloud would give.
    await addWorker();
    const { id } = await createCluster(page);

    await page.goto(`/clusters/${id}`);
    await page
        .getByRole("button", { name: `Actions for ${WORKER.name}` })
        .first()
        .click();
    await page.getByRole("menuitem", { name: "Disk usage" }).click();

    const dialog = page.getByRole("dialog", { name: `Disk usage of ${WORKER.name}` });
    await expect(dialog).toContainText("shop_data");
    await expect(dialog).toContainText("Unused images");
    await dialog.getByRole("button", { name: "Hold to remove unused images" }).click(hold);

    await expect
        .poll(() => sql("SELECT id FROM audit_logs WHERE action = 'machine.remove_unused_images'"))
        .toHaveLength(1);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
});
