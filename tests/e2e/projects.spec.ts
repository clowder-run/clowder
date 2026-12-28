import { expect, test, type Page } from "@playwright/test";
import { memberStorageState, openCreatedResource, resourcePath, rpc, sql } from "./fixtures";

const dialog = (page: Page) => page.getByRole("dialog");

const editor = (page: Page) => page.locator(".cm-content");

// The canvas header names the open project.
const projectSwitcher = (page: Page) => page.getByRole("button", { name: "Switch project" });

// The resource panel's heading.
const panelTitle = (page: Page) => page.getByRole("heading", { level: 2 });

let created = 0;

function unique(prefix: string) {
    created += 1;

    return `${prefix} ${Date.now()}-${created}`;
}

/** A cluster and project of this test's own, so lists and counts stay predictable. */
async function project(page: Page) {
    await page.goto("/projects");

    const cluster = await rpc(page, "cluster/createCluster", {
        name: unique("Projects cluster"),
        sidecarUrl: process.env.E2E_SIDECAR_URL!,
        sidecarToken: "e2e-token",
    });

    const name = unique("Project");
    const { id } = await rpc(page, "projects/createProject", { name, clusterId: cluster.id });

    return { id, name, clusterId: cluster.id };
}

async function draftSpec(resourceId: string) {
    const [row] = await sql<{ draft_spec: string | null }>(
        "SELECT draft_spec FROM resources WHERE id = $1",
        [resourceId],
    );

    return row?.draft_spec;
}

/** Replaces the whole Compose draft in the editor. */
async function replaceCompose(page: Page, text: string) {
    await editor(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    // CodeMirror auto-indents typed newlines, so paste-like insertion keeps the YAML exact.
    await page.keyboard.insertText(text);
}

const nginx = "services:\n  web:\n    image: nginx:alpine\n";

test.describe("projects", () => {
    test("a project is created in a dialog on a chosen cluster", async ({ page }) => {
        await page.goto("/clusters");
        const clusterName = unique("Home");
        await rpc(page, "cluster/createCluster", {
            name: clusterName,
            sidecarUrl: process.env.E2E_SIDECAR_URL!,
            sidecarToken: "e2e-token",
        });
        const name = unique("Website");

        await page.goto("/projects");
        await page
            .getByRole("button", { name: /new project|create project/iu })
            .first()
            .click();
        await dialog(page).getByLabel("Name").fill(name);
        await dialog(page).getByLabel("Description").fill("Marketing site");
        await dialog(page).getByRole("combobox", { name: "Select a cluster" }).click();
        await page.getByRole("option", { name: clusterName }).click();
        await dialog(page).getByRole("button", { name: "Create Project" }).click();
        await expect(dialog(page)).toHaveCount(0);

        // Creating a project opens its canvas.
        await expect(page).toHaveURL(/\/projects\/[\w-]+\/canvas/u);
        await expect(projectSwitcher(page)).toContainText(name);
        expect(
            await sql(
                `SELECT p.description, c.name AS cluster FROM projects p
                 JOIN clusters c ON c.id = p.cluster_id WHERE p.name = $1`,
                [name],
            ),
        ).toEqual([{ description: "Marketing site", cluster: clusterName }]);
    });

    test("a project can be renamed", async ({ page }) => {
        const { id } = await project(page);
        const renamed = unique("Renamed");
        await page.goto(`/projects/${id}/canvas`, { waitUntil: "networkidle" });

        await page.getByRole("button", { name: "Project settings" }).click();
        await dialog(page).getByLabel("Name").fill(renamed);
        await dialog(page).getByRole("button", { name: /save/iu }).click();
        await expect(dialog(page)).toHaveCount(0);

        await expect(projectSwitcher(page)).toContainText(renamed);
        expect(await sql("SELECT name FROM projects WHERE id = $1", [id])).toEqual([
            { name: renamed },
        ]);
    });
});

test.describe("resources", () => {
    test("a Compose resource is created, then its draft is saved", async ({ page }) => {
        const { id: projectId } = await project(page);
        const name = unique("api");
        await page.goto(`/projects/${projectId}/create`);

        await page
            .getByRole("link", { name: /^Compose\b/u })
            .first()
            .click();
        await page.getByLabel("Name").fill(name);
        await page.getByRole("button", { name: "Create resource" }).click();
        const resourceId = await openCreatedResource(page, projectId);

        await expect(panelTitle(page)).toContainText(name);

        await page.getByRole("tab", { name: "Compose" }).click();
        await replaceCompose(page, "services:\n  web:\n  image: nginx:alpine");
        // Tab indents the line instead of leaving the editor, and Shift+Tab undoes one step.
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        await page.getByRole("button", { name: "Save draft" }).click();
        await expect.poll(() => draftSpec(resourceId)).toBe(nginx);

        // The draft survives a reload and is staged for the next deploy.
        await page.reload();
        await expect(editor(page)).toContainText("image: nginx:alpine");
        await expect(page.getByText("1 change", { exact: true })).toBeVisible();
    });

    test("staged changes leave a phone's header readable", async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 740 });
        const { id: projectId } = await project(page);
        await rpc(page, "resources/createResource", {
            projectId,
            name: unique("api"),
            type: "compose",
            compose: nginx,
        });
        await page.goto(`/projects/${projectId}/canvas`);

        const changes = page.getByRole("button", { name: "1 change", exact: true });
        await expect(changes).toBeVisible();

        const box = async (name: string) =>
            (await page
                .locator("header")
                .getByRole("button", { name, exact: true })
                .boundingBox())!;

        const environment = await box("Switch environment");
        const activity = await box("Activity");
        const deploy = await box("Deploy");
        const add = await box("Add");
        expect(environment.x + environment.width).toBeLessThanOrEqual(activity.x);
        expect(deploy.y).toBeGreaterThanOrEqual(activity.y + activity.height);
        expect(add.y).toBe(deploy.y);
        expect(deploy.x + deploy.width).toBeLessThanOrEqual(add.x);
        expect(add.x + add.width).toBeLessThanOrEqual(360);

        // The environment's name shows in full; the project's is the one to truncate.
        const name = page.getByRole("button", { name: "Switch environment" }).locator("span");
        expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

        // A long one stops at half the row and truncates.
        const { id: environmentId } = await rpc(page, "environments/createEnvironment", {
            projectId,
            name: "a-very-long-environment-name-for-phones",
        });

        await page.goto(`/projects/${projectId}/canvas?env=${environmentId}`);
        await expect(name).toHaveText("a-very-long-environment-name-for-phones");
        expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

        const long = await box("Switch environment");
        const switcher = await box("Switch project");

        const row = await page
            .getByRole("button", { name: "Switch environment" })
            .locator("..")
            .evaluate((el) => el.clientWidth);

        expect(long.width).toBeLessThanOrEqual(row / 2 + 1);
        expect(switcher.x + switcher.width).toBeLessThanOrEqual(long.x);
        expect(long.x + long.width).toBeLessThanOrEqual((await box("Activity")).x);
    });

    test("invalid Compose is saved but cannot be deployed", async ({ page }) => {
        const { id: projectId } = await project(page);

        const { id: resourceId } = await rpc(page, "resources/createResource", {
            projectId,
            name: unique("broken"),
            type: "compose",
        });

        await page.goto(resourcePath(projectId, resourceId, "compose"));

        await replaceCompose(page, "services: [not, a, map\n");
        await page.getByRole("button", { name: "Save draft" }).click();
        await expect.poll(() => draftSpec(resourceId)).toBe("services: [not, a, map\n");

        await page.getByRole("button", { name: "Deploy", exact: true }).click();
        await expect(page.getByText(/Save a valid Compose spec/u)).toBeVisible();
        expect(
            await sql("SELECT id FROM deployments WHERE resource_id = $1", [resourceId]),
        ).toEqual([]);
    });

    test("a service moves out of its resource's frame into a new resource", async ({ page }) => {
        const { id: projectId } = await project(page);

        const name = unique("stack");

        const { id: resourceId } = await rpc(page, "resources/createResource", {
            projectId,
            name,
            type: "compose",
            compose: "services:\n  web:\n    image: nginx:alpine\n  cache:\n    image: redis\n",
        });

        await page.goto(`/projects/${projectId}`);

        await page.getByRole("button", { name: `${name} options` }).click();
        await page.getByRole("menuitem", { name: "Move service…" }).click();
        // Several services default to the first one and a new resource.
        await dialog(page).getByRole("button", { name: "Move", exact: true }).click();
        await expect(dialog(page)).toHaveCount(0);

        await expect
            .poll(() =>
                sql<{ name: string }>(
                    "SELECT name FROM resources WHERE project_id = $1 AND id <> $2",
                    [projectId, resourceId],
                ),
            )
            .toEqual([{ name: "web" }]);
        expect(await draftSpec(resourceId)).not.toContain("web:");
    });

    test("a template creates a ready-to-deploy resource", async ({ page }) => {
        const { id: projectId } = await project(page);
        const name = unique("notify");
        await page.goto(`/projects/${projectId}/create`);

        await page.getByLabel("Search templates").fill("ntfy");
        await page.getByRole("link", { name: /ntfy/iu }).first().click();
        await page.getByLabel("Name").fill(name);
        await page.getByRole("button", { name: "Create resource" }).click();
        await openCreatedResource(page, projectId);

        await expect(panelTitle(page)).toContainText(name);
        await page.getByRole("tab", { name: "Compose" }).click();
        await expect(editor(page)).toContainText("ntfy");
        await expect(page.getByRole("button", { name: "Deploy", exact: true })).toBeEnabled();
    });

    test("duplicating an app without its database says they share it", async ({ page }) => {
        const { id: projectId } = await project(page);
        const name = unique("Git");

        const app = await rpc(page, "resources/createResource", {
            projectId,
            name,
            template: { appId: "forgejo", version: "17" },
        });

        await page.goto(`/projects/${projectId}/canvas?edit=duplicate:${app.id}`);
        await expect(dialog(page)).toContainText(`The copy keeps using ${name} Database`);

        // In one group, its copies use each other, so there is nothing to warn about.
        const { id: groupId } = await rpc(page, "resources/createGroup", {
            projectId,
            name,
            resourceIds: (
                await sql<{ id: string }>("SELECT id FROM resources WHERE project_id = $1", [
                    projectId,
                ])
            ).map(({ id }) => id),
        });

        await page.goto(`/projects/${projectId}/canvas?edit=duplicate:${groupId}`);
        await expect(dialog(page)).toContainText("Volumes aren't copied.");
        await expect(dialog(page)).not.toContainText("keeps using");
    });

    test("a resource's icon is set from a link in its settings", async ({ page }) => {
        const { id: projectId } = await project(page);

        const { id: resourceId } = await rpc(page, "resources/createResource", {
            projectId,
            name: unique("iconless"),
            type: "compose",
        });

        const icon = "https://example.com/icon.png";
        await page.goto(resourcePath(projectId, resourceId, "settings"));

        await page.getByRole("button", { name: "Use a link" }).click();
        await dialog(page).getByLabel("Image URL").fill(icon);
        await dialog(page).getByRole("button", { name: "Use icon" }).click();
        await expect(dialog(page)).toHaveCount(0);
        await expect(page.locator(`.svelte-flow img[src="${icon}"]`)).toHaveCount(1);

        expect(await sql("SELECT icon FROM resources WHERE id = $1", [resourceId])).toEqual([
            { icon },
        ]);
    });

    test("a database template opens with its database tabs", async ({ page }) => {
        const { id: projectId } = await project(page);
        const name = unique("db");
        await page.goto(`/projects/${projectId}/create`);

        await page
            .getByRole("link", { name: /PostgreSQL/u })
            .first()
            .click();
        await page.getByLabel("Name").fill(name);
        await page.getByRole("button", { name: "Create resource" }).click();
        await openCreatedResource(page, projectId);

        await expect(panelTitle(page)).toContainText(name);
        await expect(page.getByRole("tab", { name: "Tables" })).toBeVisible();
        expect(
            await sql("SELECT settings->>'engine' AS engine FROM resources WHERE name = $1", [
                name,
            ]),
        ).toEqual([{ engine: "postgresql" }]);
    });

    test("a resource is renamed from its settings", async ({ page }) => {
        const { id: projectId } = await project(page);

        const { id: resourceId } = await rpc(page, "resources/createResource", {
            projectId,
            name: unique("old"),
            type: "compose",
        });

        const renamed = unique("new");
        await page.goto(resourcePath(projectId, resourceId, "settings"));

        await page.getByRole("button", { name: "Rename" }).click();
        await page.getByLabel("Resource name").fill(renamed);
        await page.getByRole("button", { name: "Save" }).click();
        await expect(page.getByLabel("Resource name")).toHaveCount(0);

        await expect(panelTitle(page)).toContainText(renamed);
        expect(await sql("SELECT name FROM resources WHERE id = $1", [resourceId])).toEqual([
            { name: renamed },
        ]);
    });

    test("a group is renamed in place from its frame's menu", async ({ page }) => {
        const { id: projectId } = await project(page);

        const { id: resourceId } = await rpc(page, "resources/createResource", {
            projectId,
            name: unique("member"),
            type: "compose",
        });

        const name = unique("Group");

        const { id: groupId } = await rpc(page, "resources/createGroup", {
            projectId,
            name,
            resourceIds: [resourceId],
        });

        const renamed = unique("Renamed group");
        await page.goto(`/projects/${projectId}`);

        await page.getByRole("button", { name: `${name} options` }).click();
        await page.getByRole("menuitem", { name: "Rename" }).click();
        // Focused after the menu closes, so typing goes straight into it.
        await expect(page.getByLabel("Group name")).toBeFocused();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.insertText(renamed);
        await page.keyboard.press("Enter");

        await expect(page.getByLabel("Group name")).toHaveCount(0);
        await expect(page.getByText(renamed)).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        expect(await sql("SELECT name FROM resource_groups WHERE id = $1", [groupId])).toEqual([
            { name: renamed },
        ]);
    });

    test("Back and Forward walk through the canvas panels that were opened", async ({ page }) => {
        const { id: projectId } = await project(page);

        const create = async (name: string) => {
            const { id } = await rpc(page, "resources/createResource", {
                projectId,
                name,
                type: "compose",
            });

            return { id, name };
        };

        const first = await create(unique("first"));
        const second = await create(unique("second"));

        const panel = (name: string) =>
            page.getByRole("complementary", { name: `${name} details` });

        // The canvas keeps a deployment stream open, so wait for its panel rather than network idle.
        await page.goto(`/projects/${projectId}/canvas?node=${first.id}`);
        await expect(panel(first.name)).toBeVisible();

        await panel(first.name).getByRole("tab", { name: "Settings" }).click();
        await expect(page).toHaveURL(/tab=settings/u);

        // The open panel covers the other card, so close it first.
        await panel(first.name).getByRole("button", { name: "Close details" }).click();
        // URL writes are throttled; selecting before the close lands would merge both into one entry.
        await expect(page).not.toHaveURL(/node=/u);
        await page.locator(`.svelte-flow__node[data-id="${second.id}"]`).click();
        await expect(panel(second.name)).toBeVisible();
        // The panel shows the queued value before the throttled write lands, and Back drops queued writes.
        await expect(page).toHaveURL(new RegExp(`node=${second.id}`, "u"));

        await page.goBack();
        await expect(panel(second.name)).toBeHidden();

        await page.goBack();
        await expect(panel(first.name)).toBeVisible();
        await expect(panel(first.name).getByRole("tab", { name: "Settings" })).toHaveAttribute(
            "aria-selected",
            "true",
        );

        await page.goBack();
        await expect(page).not.toHaveURL(/tab=/u);
        await expect(panel(first.name).getByRole("tab", { name: "Settings" })).toHaveAttribute(
            "aria-selected",
            "false",
        );

        await page.goForward();
        await page.goForward();
        await page.goForward();
        await expect(panel(second.name)).toBeVisible();
    });
});

test.describe("as a member", () => {
    test.use({ storageState: memberStorageState });

    test("projects and resources can be browsed", async ({ page }) => {
        await page.goto("/projects");
        await page.getByRole("link", { name: "Shop" }).first().click();
        // Projects open on the canvas; a card opens its resource's panel.
        await page.locator(".svelte-flow__node").getByText("api", { exact: true }).click();
        await expect(panelTitle(page)).toContainText("api");
        await page.getByRole("tab", { name: "Compose" }).click();
        await expect(editor(page)).toContainText("nginx:alpine");
    });
});

test("the Activity panel lists deployments and changes beside the canvas", async ({ page }) => {
    const { id: projectId, clusterId } = await project(page);

    const create = async (name: string) => {
        const { id } = await rpc(page, "resources/createResource", {
            projectId,
            name,
            type: "compose",
        });

        return { id, name };
    };

    const api = await create("api");
    const worker = await create("worker");

    for (const { id, name } of [api, worker])
        await rpc(page, "resources/updateDetails", {
            projectId,
            resourceId: id,
            name,
            description: "Edited",
        });

    await sql(
        `INSERT INTO deployments (id, job_id, cluster_id, resource_id, name, status, created_at, updated_at, finished_at)
         SELECT gen_random_uuid(), gen_random_uuid()::text, $1::uuid, $2::uuid, 'DeployResource', status, at, at, at
         FROM (VALUES ('ready', now() - interval '2 days'), ('failed', now() - interval '1 day')) AS past (status, at)`,
        [clusterId, api.id],
    );

    // Wide enough for the panel to sit beside the canvas instead of over it.
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/projects/${projectId}/canvas`);
    await page.getByRole("button", { name: "Activity", exact: true }).click();
    await expect(page).toHaveURL(/activity=true/u);

    const panel = page.getByRole("complementary", { name: "Activity" });
    const entries = panel.getByRole("listitem");
    await expect(panel.getByText("Updated resource", { exact: true })).toHaveCount(2);
    await expect(panel).toContainText("Created resource");
    await expect(panel).toContainText("Deployment successful");
    await expect(panel).toContainText("Deployment failed");
    await expect(entries).toHaveCount(7);

    await panel.getByRole("combobox", { name: "Filter by activity" }).click();
    await page.getByRole("option", { name: "Deployments" }).click();
    await expect(entries).toHaveCount(2);

    // Opening a resource keeps the panel and its filter.
    await panel.getByRole("link", { name: "api", exact: true }).first().click();
    await expect(page.getByRole("complementary", { name: "api details" })).toBeVisible();
    await expect(entries).toHaveCount(2);

    await panel.getByRole("button", { name: "Close activity" }).click();
    await expect(panel).toHaveCount(0);

    await sql(
        `INSERT INTO deployments (id, job_id, cluster_id, resource_id, name, status, created_at, updated_at, finished_at)
         SELECT gen_random_uuid(), gen_random_uuid()::text, $1::uuid, $2::uuid, 'DeployResource', 'ready', at, at, at
         FROM (SELECT now() - interval '3 days' - n * interval '1 minute' AS at FROM generate_series(1, 40) AS n) AS past`,
        [clusterId, api.id],
    );

    // Without the room it floats, so the canvas keeps its graph, and opening a resource closes it.
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`/projects/${projectId}/canvas?activity=true`);
    await expect(entries.first()).toBeVisible();
    await expect(page.locator(".svelte-flow")).toBeVisible();

    // Scrolling down loads the older ones.
    await expect(entries).toHaveCount(30);
    await entries.last().scrollIntoViewIfNeeded();
    await expect(entries).toHaveCount(47);

    await panel.getByRole("link", { name: "worker", exact: true }).first().click();
    await expect(page.getByRole("complementary", { name: "worker details" })).toBeVisible();
    await expect(panel).toHaveCount(0);

    // Its recent deployments would push the seeded projects off the home page for later specs.
    await sql("DELETE FROM projects WHERE id = $1", [projectId]);
});
