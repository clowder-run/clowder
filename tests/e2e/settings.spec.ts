import { expect, test, type Page } from "@playwright/test";
import {
    anonymousContext,
    freshAccount,
    ids,
    memberStorageState,
    newAccount,
    organizationId,
    sql,
    hold,
} from "./fixtures";

// Wait until the app has hydrated; a click on the server-rendered page has no handler yet.
const openTab = (page: Page, tab: "organization" | "account" | "audit-log") =>
    page.goto(`/settings?tab=${tab}`, { waitUntil: "networkidle" });

/** A dialog's primary button, so "Delete" in a list never matches by mistake. */
const dialog = (page: Page) => page.getByRole("dialog").or(page.getByRole("alertdialog"));

async function rpc(page: Page, path: string, headers: Record<string, string> = {}) {
    return page.request.post(`/rpc/api/${path}`, {
        data: {},
        headers: { origin: process.env.E2E_BASE_URL!, ...headers },
    });
}

test("Back returns to the previous settings tab", async ({ page }) => {
    await openTab(page, "account");
    await expect(page.getByRole("region", { name: "Sessions" })).toBeVisible();

    await page.getByRole("tab", { name: "Organization" }).click();
    await expect(page.getByRole("region", { name: "Members" })).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/tab=account/u);
    await expect(page.getByRole("region", { name: "Sessions" })).toBeVisible();
});

test("links to the old sections open the tab that has them", async ({ page }) => {
    await page.goto("/settings?section=security");
    await expect(page).toHaveURL(/\/settings\?tab=account$/u);
    await expect(page.getByRole("button", { name: "Change password" })).toBeVisible();

    await page.goto("/settings?section=audit-log&action=project.create");
    await expect(page).toHaveURL(/action=project\.create&tab=audit-log/u);
    await expect(page.getByRole("region", { name: "Audit log" })).toBeVisible();
});

test.describe("account", () => {
    test("changing your name shows everywhere", async ({ browser }) => {
        const { account, context, page } = await freshAccount(browser);
        await openTab(page, "account");

        await page.getByRole("button", { name: "Edit profile" }).click();
        await dialog(page).getByLabel("Full name").fill("Renamed Person");
        await dialog(page).getByRole("button", { name: "Save changes" }).click();
        await expect(page.getByText("Profile updated")).toBeVisible();

        await page.reload();
        await expect(
            page.getByRole("button", { name: "Account menu for Renamed Person" }),
        ).toBeVisible();
        expect(await sql(`SELECT name FROM "user" WHERE email = $1`, [account.email])).toEqual([
            { name: "Renamed Person" },
        ]);
        await context.close();
    });

    test("a picture is cropped, then saved with the profile", async ({ browser }) => {
        const { account, context, page } = await freshAccount(browser);
        const members = page.getByRole("region", { name: "Members" });
        await openTab(page, "organization");
        await expect(members.getByText(account.email)).toBeVisible();
        await expect(members.locator("img")).toHaveCount(0);
        await page.getByRole("tab", { name: "Account" }).click();
        await page.getByRole("button", { name: "Edit profile" }).click();
        await dialog(page)
            .getByLabel("Profile picture")
            .setInputFiles({
                name: "me.png",
                mimeType: "image/png",
                buffer: await page.screenshot(),
            });
        await expect(dialog(page)).toContainText("Crop picture");
        await dialog(page).getByRole("button", { name: "Apply" }).click();
        await dialog(page).getByRole("button", { name: "Save changes" }).click();
        await expect(page.getByText("Profile updated")).toBeVisible();

        const [saved] = await sql(`SELECT image FROM "user" WHERE email = $1`, [account.email]);
        expect(saved!.image).toMatch(/^data:image\/webp;base64,/u);

        // The members were loaded before, with the old picture.
        await page.getByRole("tab", { name: "Organization" }).click();
        await expect(members.locator("img")).toBeVisible();
        await context.close();
    });

    test("changing your password checks the old one and signs out other sessions", async ({
        browser,
    }) => {
        const { account, context, page } = await freshAccount(browser);
        // A second session for the same account, e.g. another browser.
        const other = await anonymousContext(browser);
        await other.request.post("/api/auth/sign-in/email", {
            data: { email: account.email, password: account.password },
            headers: { origin: process.env.E2E_BASE_URL! },
        });

        await openTab(page, "account");
        await page.getByRole("button", { name: "Change password" }).click();
        await dialog(page).getByLabel("Current password").fill("not-my-password");
        await dialog(page).getByLabel("New password", { exact: true }).fill("a-brand-new-password");
        await dialog(page).getByLabel("Confirm new password").fill("something-else");
        await expect(page.getByText("Passwords do not match.")).toBeVisible();
        await expect(dialog(page).getByRole("button", { name: "Change password" })).toBeDisabled();

        await dialog(page).getByLabel("Confirm new password").fill("a-brand-new-password");
        await dialog(page).getByRole("button", { name: "Change password" }).click();
        await expect(dialog(page).getByRole("alert")).toContainText(/password/iu);

        await dialog(page).getByLabel("Current password").fill(account.password);
        await dialog(page).getByRole("button", { name: "Change password" }).click();
        await expect(page.getByText("Password changed")).toBeVisible();

        // The other session is signed out right away; this one still works.
        const otherPage = await other.newPage();
        await otherPage.goto("/projects");
        await expect(otherPage).toHaveURL(/\/login/u);

        const response = await other.request.post("/rpc/api/projects/listProjects", {
            data: {},
            headers: { origin: process.env.E2E_BASE_URL! },
        });

        expect(response.status()).toBe(401);
        await page.goto("/projects");
        await expect(page).toHaveURL(/\/projects$/u);

        // Only the new password logs in.
        const visitor = await anonymousContext(browser);
        const loginPage = await visitor.newPage();
        await loginPage.goto("/login");
        await loginPage.getByLabel("Email").fill(account.email);
        await loginPage.getByLabel("Password").fill(account.password);
        await loginPage.getByRole("button", { name: "Sign in" }).click();
        await expect(loginPage.getByRole("alert")).toBeVisible();
        await loginPage.getByLabel("Password").fill("a-brand-new-password");
        await loginPage.getByRole("button", { name: "Sign in" }).click();
        await expect(loginPage).toHaveURL(/\/$/u);

        await Promise.all([context.close(), other.close(), visitor.close()]);
    });
});

test.describe("organization", () => {
    test("an owner can rename the organization", async ({ browser }) => {
        const { context, page, organizationId } = await freshAccount(browser);
        await openTab(page, "organization");
        await page.getByRole("button", { name: "Edit organization" }).click();

        // Better Auth ids are mixed case; slugs are not.
        const slug = `renamed-org-${organizationId.slice(0, 8).toLowerCase()}`;

        await dialog(page).getByLabel("Name").fill("Renamed Org");
        await dialog(page).getByLabel("Slug").fill(slug);
        await dialog(page).getByRole("button", { name: "Save changes" }).click();
        await expect(page.getByText("Organization updated")).toBeVisible();

        expect(
            await sql("SELECT name, slug FROM organization WHERE id = $1", [organizationId]),
        ).toEqual([{ name: "Renamed Org", slug }]);
        await context.close();
    });

    test("an invited person joins with the invited role, and can be removed", async ({
        browser,
    }) => {
        const owner = await freshAccount(browser);
        const invitee = newAccount();
        await openTab(owner.page, "organization");

        await owner.page.getByRole("button", { name: "Invite member" }).click();
        await dialog(owner.page).getByLabel("Email").fill(invitee.email);
        await dialog(owner.page).getByRole("combobox", { name: "Role" }).click();
        await owner.page.getByRole("option", { name: "Admin" }).click();
        await dialog(owner.page).getByRole("button", { name: "Create invite" }).click();

        const link = dialog(owner.page).getByText(/\/invite\/[\w-]+/u);
        await expect(link).toBeVisible();
        const invitePath = new URL((await link.textContent())!.trim()).pathname;
        await dialog(owner.page).getByRole("button", { name: "Done" }).click();
        await expect(owner.page.getByText(invitee.email)).toBeVisible();
        await expect(owner.page.getByText("Invited", { exact: true })).toBeVisible();

        // The link survives logging in and signing up on the way.
        const guest = await anonymousContext(browser);
        const page = await guest.newPage();
        await page.goto(invitePath);
        await expect(page).toHaveURL(/\/login\?next=/u);
        await page.getByRole("link", { name: "Create an account" }).click();
        await page.getByLabel("Full name").fill(invitee.name);
        await page.getByLabel("Email").fill(invitee.email);
        await page.getByLabel("Password").fill(invitee.password);
        await page.getByRole("button", { name: "Create account" }).click();

        await expect(page).toHaveURL(new RegExp(`${invitePath}$`, "u"));
        await expect(page.getByText(`invited you to join`)).toContainText("as admin");
        await page.getByRole("button", { name: "Accept invitation" }).click();
        await expect(page).toHaveURL(/\/$/u);

        expect(
            await sql(
                `SELECT m.role FROM member m JOIN "user" u ON u.id = m.user_id
                 WHERE u.email = $1 AND m.organization_id = $2`,
                [invitee.email, owner.organizationId],
            ),
        ).toEqual([{ role: "admin" }]);

        await owner.page.reload();
        await expect(owner.page.getByText("Invited", { exact: true })).toHaveCount(0);
        await owner.page.getByRole("button", { name: `Actions for ${invitee.name}` }).click();
        await owner.page.getByRole("menuitem", { name: "Remove member" }).click();
        await expect(dialog(owner.page)).toContainText(`Remove ${invitee.name}?`);
        await dialog(owner.page).getByRole("button", { name: "Remove" }).click(hold);
        await expect(owner.page.getByText(invitee.email)).toHaveCount(0);

        expect(
            await sql(
                `SELECT m.id FROM member m JOIN "user" u ON u.id = m.user_id
                 WHERE u.email = $1 AND m.organization_id = $2`,
                [invitee.email, owner.organizationId],
            ),
        ).toEqual([]);
        await Promise.all([owner.context.close(), guest.close()]);
    });

    test("an invitation can be cancelled", async ({ browser }) => {
        const { context, page, organizationId } = await freshAccount(browser);
        const invitee = newAccount();
        await openTab(page, "organization");

        await page.getByRole("button", { name: "Invite member" }).click();
        await dialog(page).getByLabel("Email").fill(invitee.email);
        await dialog(page).getByRole("button", { name: "Create invite" }).click();
        await dialog(page).getByRole("button", { name: "Done" }).click();

        // It shows even when the members answer after the invitations.
        await page.route("**/organization/list-members*", async (route) => {
            await new Promise((done) => setTimeout(done, 1000));
            await route.continue();
        });
        await page.reload();

        await page
            .getByRole("button", { name: `Actions for invitation to ${invitee.email}` })
            .click();
        await page.getByRole("menuitem", { name: "Cancel invitation" }).click();
        await expect(page.getByText(invitee.email)).toHaveCount(0);
        expect(
            await sql("SELECT status FROM invitation WHERE organization_id = $1", [organizationId]),
        ).toEqual([{ status: "canceled" }]);
        await context.close();
    });

    test("an invitation cannot be accepted by someone else", async ({ browser }) => {
        const owner = await freshAccount(browser);
        await openTab(owner.page, "organization");
        await owner.page.getByRole("button", { name: "Invite member" }).click();
        await dialog(owner.page).getByLabel("Email").fill(newAccount().email);
        await dialog(owner.page).getByRole("button", { name: "Create invite" }).click();
        const link = dialog(owner.page).getByText(/\/invite\/[\w-]+/u);
        const invitePath = new URL((await link.textContent())!.trim()).pathname;

        const stranger = await freshAccount(browser);
        await stranger.page.goto(invitePath);
        await expect(stranger.page.getByRole("alert")).toBeVisible();
        await expect(stranger.page.getByRole("button", { name: "Accept invitation" })).toHaveCount(
            0,
        );
        await Promise.all([owner.context.close(), stranger.context.close()]);
    });
});

test.describe("API keys", () => {
    test("a key is limited to the projects and environments picked", async ({ page }) => {
        await openTab(page, "organization");
        await page.getByRole("button", { name: "Create key" }).first().click();
        await dialog(page).getByLabel("Name").fill("Shop only");

        const access = dialog(page).getByLabel("Project access");

        const chip = (name: string) =>
            dialog(page).getByRole("button", { name: `Remove ${name}`, exact: true });

        // Removing the last target must not fall back to every project.
        await chip("All projects").click();
        await dialog(page).getByRole("button", { name: "Create key" }).click();
        await expect(dialog(page).getByRole("alert")).toContainText("Select at least one project.");

        await access.fill("Shop");
        await page.getByRole("option", { name: "Shop", exact: true }).click();
        await expect(chip("Shop")).toBeVisible();
        await access.fill("Shop");
        await page.getByRole("option", { name: "Shop / production" }).click();
        await expect(chip("Shop / production")).toBeVisible();
        await expect(chip("Shop")).toHaveCount(0);

        // Escape closes the list, not the dialog.
        await access.fill("Shop");
        await expect(page.getByRole("listbox")).toBeVisible();
        await access.press("Escape");
        await expect(page.getByRole("listbox")).toHaveCount(0);
        await dialog(page).getByRole("button", { name: "Create key" }).click();
        await expect(dialog(page)).toContainText("API key created");

        expect(
            await sql(
                `SELECT k.target_scope, e.environment_id FROM apikey k
                JOIN api_key_environments e ON e.api_key_id = k.id WHERE k.name = 'Shop only'`,
            ),
        ).toEqual([{ target_scope: "selected", environment_id: ids.shop }]);
        await sql("DELETE FROM apikey WHERE name = 'Shop only'");
    });

    test("a created key calls the API until it is deleted", async ({ browser }) => {
        const { context, page } = await freshAccount(browser);
        await openTab(page, "organization");
        await expect(page.getByText("No API keys yet")).toBeVisible();

        await page.getByRole("button", { name: "Create key" }).click();
        await dialog(page).getByLabel("Name").fill("CI deploys");
        await dialog(page).getByRole("button", { name: "Create key" }).click();
        await expect(dialog(page)).toContainText("API key created");
        const key = (await dialog(page).locator("code").textContent())!.trim();
        expect(key).toMatch(/^clowder_/u);
        await dialog(page).getByRole("button", { name: "Done" }).click();
        await expect(page.getByText("CI deploys")).toBeVisible();

        const anonymous = await anonymousContext(browser);
        const caller = await anonymous.newPage();
        expect((await rpc(caller, "projects/listProjects")).status()).toBe(401);
        expect((await rpc(caller, "projects/listProjects", { "x-api-key": key })).status()).toBe(
            200,
        );
        expect(
            (
                await rpc(caller, "projects/listProjects", {
                    authorization: `Bearer ${key}`,
                })
            ).status(),
        ).toBe(200);
        // Cross-origin requests with a Bearer key pass the /rpc/api origin check,
        // while cross-origin cookie requests without a Bearer key are rejected.
        expect(
            (
                await rpc(caller, "projects/listProjects", {
                    origin: "https://other.example",
                    authorization: `Bearer ${key}`,
                })
            ).status(),
        ).toBe(200);
        expect(
            (
                await rpc(page, "projects/listProjects", {
                    origin: "https://other.example",
                    authorization: "Basic dXNlcjpwYXNz",
                })
            ).status(),
        ).toBe(403);
        // An invalid Bearer key alongside a valid session cookie must not fall back to the session.
        expect(
            (
                await rpc(page, "projects/listProjects", {
                    authorization: "Bearer clowder_invalid",
                })
            ).status(),
        ).toBe(401);
        expect(
            (
                await caller.request.get("/api/v1/projects", {
                    headers: { authorization: `Bearer ${key}` },
                })
            ).status(),
        ).toBe(200);

        await page.getByRole("button", { name: "Actions for CI deploys" }).click();
        await page.getByRole("menuitem", { name: "Delete" }).click();
        await expect(dialog(page)).toContainText("Delete CI deploys?");
        await dialog(page).getByRole("button", { name: "Delete" }).click(hold);
        await expect(page.getByText("No API keys yet")).toBeVisible();

        expect((await rpc(caller, "projects/listProjects", { "x-api-key": key })).status()).toBe(
            401,
        );
        expect(
            (
                await rpc(caller, "projects/listProjects", {
                    authorization: `Bearer ${key}`,
                })
            ).status(),
        ).toBe(401);
        await Promise.all([context.close(), anonymous.close()]);
    });
});

test.describe("audit log", () => {
    test("shows who did what from where, and filters it", async ({ browser }) => {
        const { account, context, page } = await freshAccount(browser);
        await openTab(page, "organization");
        await page.getByRole("button", { name: "Create key" }).click();
        await dialog(page).getByLabel("Name").fill("CI deploys");
        await dialog(page).getByRole("button", { name: "Create key" }).click();
        await expect(dialog(page)).toContainText("API key created");

        // Goes over the WebSocket, whose client address SvelteKit doesn't resolve.
        await openTab(page, "organization");
        await page.getByRole("button", { name: "Add image" }).first().click();
        await dialog(page).getByRole("textbox").last().fill("docker.io/library/alpine:3");
        await dialog(page).getByRole("button", { name: "Add image" }).click();
        await expect(dialog(page)).toHaveCount(0);

        await openTab(page, "audit-log");
        const entries = page.getByRole("region", { name: "Audit log" }).getByRole("row");
        await expect(entries.filter({ hasText: "Created API key CI deploys" })).toContainText(
            account.email,
        );
        await expect(
            entries.filter({ hasText: "Added sandbox image docker.io/library/alpine:3" }),
        ).toContainText(/\d+\.\d+\.\d+\.\d+/u);

        await page.getByRole("combobox", { name: "Filter by action" }).fill("Created API");
        await page.getByRole("option", { name: "Created API key" }).click();
        await expect(page).toHaveURL(/action=api_key\.create/u);
        // Its header and the one entry.
        await expect(entries).toHaveCount(2);
        await context.close();
    });
});

test("registry logins can be replaced and removed", async ({ browser }) => {
    const { context, page, organizationId } = await freshAccount(browser);

    await sql(
        `INSERT INTO registry_logins (id, organization_id, registry, username, password, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'registry-1.docker.io', 'robot', 'old', now(), now())`,
        [organizationId],
    );
    await openTab(page, "organization");

    const logins = page.getByRole("region", { name: "Registry logins" });
    await expect(logins.getByRole("listitem")).toContainText("Docker Hub");

    await logins.getByRole("button", { name: "Actions for Docker Hub" }).click();
    await page.getByRole("menuitem", { name: "Replace" }).click();
    await expect(dialog(page).getByLabel("Registry")).toHaveValue("Docker Hub");
    await expect(dialog(page).getByLabel("Username")).toHaveValue("robot");
    await expect(dialog(page).getByLabel("Password or access token")).toHaveValue("");
    await page.keyboard.press("Escape");

    // Loopback is never reached, so this one can't be checked.
    await logins.getByRole("button", { name: "Add registry login" }).click();
    await dialog(page).getByLabel("Registry").fill("127.0.0.1:5000");
    await dialog(page).getByLabel("Username").fill("robot");
    await dialog(page).getByLabel("Password or access token").fill("s3cret");
    await dialog(page).getByRole("button", { name: "Save login" }).click();
    await expect(dialog(page).getByRole("alert")).toContainText("Couldn't reach 127.0.0.1:5000");
    await page.keyboard.press("Escape");
    await logins.getByRole("button", { name: "Add registry login" }).click();
    await expect(dialog(page).getByLabel("Registry")).toHaveValue("");
    await page.keyboard.press("Escape");

    await logins.getByRole("button", { name: "Actions for Docker Hub" }).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await dialog(page).getByRole("button", { name: "Remove login" }).click(hold);
    await expect(logins.getByRole("listitem")).toHaveCount(0);
    await context.close();
});

test.describe("danger zone", () => {
    test("an empty organization can be deleted", async ({ browser }) => {
        const { context, page, organizationId } = await freshAccount(browser);
        await openTab(page, "organization");

        await page.getByRole("button", { name: "Delete organization" }).click();
        await expect(dialog(page)).toContainText("can't be undone");
        await dialog(page).getByRole("button", { name: "Delete" }).click(hold);

        // It was their only organization, so they are asked to create another.
        await expect(page).toHaveURL(/\/setup$/u);
        expect(await sql("SELECT id FROM organization WHERE id = $1", [organizationId])).toEqual(
            [],
        );
        await context.close();
    });

    test("an organization that still has clusters is kept", async ({ browser }) => {
        const { context, page, organizationId } = await freshAccount(browser);

        const created = await page.request.post("/rpc/api/cluster/createCluster", {
            data: {
                name: "Keep me",
                sidecarUrl: process.env.E2E_SIDECAR_URL!,
                sidecarToken: "e2e-token",
            },
            headers: { origin: process.env.E2E_BASE_URL! },
        });

        expect(created.ok()).toBe(true);
        await openTab(page, "organization");

        await page.getByRole("button", { name: "Delete organization" }).click();
        await dialog(page).getByRole("button", { name: "Delete" }).click(hold);

        await expect(dialog(page)).toContainText("clusters and S3 connections first");
        expect(await sql("SELECT id FROM organization WHERE id = $1", [organizationId])).toEqual([
            { id: organizationId },
        ]);
        await context.close();
    });
});

test.describe("as a member", () => {
    test.use({ storageState: memberStorageState });

    test("owner-only parts are hidden", async ({ page }) => {
        // The audit log is for owners, so its link falls back to the first tab.
        await openTab(page, "audit-log");
        await expect(page.getByRole("tab")).toHaveText(["Organization", "Account"]);
        await expect(
            page.getByRole("region", { name: "Members" }).getByRole("table"),
        ).toBeVisible();
        await expect(page.getByRole("region", { name: "Organization" })).toBeVisible();

        for (const name of [
            "Invite member",
            "Create key",
            "Edit organization",
            "Delete organization",
        ])
            await expect(page.getByRole("button", { name })).toHaveCount(0);
    });

    test("the API refuses owner-only actions", async ({ page }) => {
        await page.goto("/settings");

        const created = await page.request.post("/api/auth/api-key/create", {
            data: { name: "sneaky", organizationId: await organizationId() },
            headers: { origin: process.env.E2E_BASE_URL! },
        });

        expect(created.ok()).toBe(false);
    });
});

test("an old link to the notification settings opens their page", async ({ page }) => {
    await page.goto("/settings?section=notifications");
    await expect(page).toHaveURL(/\/notifications$/u);
    await expect(page.getByRole("button", { name: "Add channel" }).first()).toBeVisible();
});
