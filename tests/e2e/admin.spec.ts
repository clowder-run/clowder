import { expect, test } from "@playwright/test";
import {
    anonymousContext,
    clientHeaders,
    ids,
    member,
    newAccount,
    sql,
    user,
    hold,
} from "./fixtures";

test("the overview shows trouble and whether the worker runs", async ({ page }) => {
    await sql(
        `INSERT INTO deployments (id, cluster_id, name, status, job_id, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'DeployCaddy', 'failed', gen_random_uuid()::text, now(), now())`,
        [ids.mainCluster],
    );
    await page.goto("/admin");

    const trouble = page.getByRole("listitem").filter({ hasText: "Caddy deployment" });

    await expect(trouble.getByText("Failed")).toBeVisible();
    await expect(trouble.getByRole("link")).toHaveAttribute("href", /^\/deployments\//u);
    await expect(page.getByText("Running", { exact: true })).toBeVisible();

    const chart = (days: number) =>
        page.getByLabel(`Deployments per day, last ${days} days: 0% succeeded`);

    await expect(chart(30)).toBeVisible();
    await page.getByRole("button", { name: "Last 7 days" }).click();
    await expect(chart(7)).toBeVisible();
    await expect(page).toHaveURL(/[?&]days=7/u);
    await sql("DELETE FROM deployments WHERE name = 'DeployCaddy'");

    await page.getByRole("link", { name: /^Organizations \d+$/u }).click();
    await expect(page).toHaveURL(/\/admin\/organizations$/u);
    await expect(page.getByRole("row", { name: /Acme/u })).toContainText(user.email);
    await page.goto("/admin/settings");
    await expect(page.getByRole("switch", { name: "Allow user signups" })).toBeEnabled();
});

test("an admin sets a password, bans and deletes a user", async ({ page, browser }) => {
    const account = newAccount();
    const context = await anonymousContext(browser);

    const signIn = async (password: string) => {
        const response = await context.request.post("/api/auth/sign-in/email", {
            data: { email: account.email, password },
            headers: { origin: process.env.E2E_BASE_URL!, ...clientHeaders() },
        });

        return response.status();
    };

    const signedUp = await context.request.post("/api/auth/sign-up/email", {
        data: account,
        headers: { origin: process.env.E2E_BASE_URL! },
    });

    expect(signedUp.ok()).toBe(true);

    await page.goto("/admin/users");
    await page.getByRole("searchbox", { name: "Search users" }).fill(account.email);

    const row = page.getByRole("row", { name: new RegExp(account.email, "u") });

    const act = async (name: string) => {
        await row.getByRole("button", { name: /^Actions for/u }).click();
        await page.getByRole("menuitem", { name }).click();
    };

    await expect(page.getByText("1 total")).toBeVisible();
    await expect(page).toHaveURL(/[?&]q=/u);

    await act("Set password");
    await page.getByLabel("New password").fill("another-password-123");
    await page.getByRole("button", { name: "Set password" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // The session from signing up is gone too.
    const session = await context.request.get("/api/auth/get-session");
    expect(await session.json()).toBeNull();
    expect(await signIn(account.password)).toBe(401);
    expect(await signIn("another-password-123")).toBe(200);

    await act("Ban");
    await page.getByRole("alertdialog").getByRole("button", { name: "Ban" }).click(hold);
    await expect(row.getByText("Banned")).toBeVisible();
    expect(await signIn("another-password-123")).toBe(403);
    await page.getByRole("searchbox", { name: "Search users" }).fill("");
    await expect(page.getByText(user.email)).toBeVisible();
    await page.getByRole("searchbox", { name: "Search users" }).fill(account.email);
    await expect(page.getByText("1 total")).toBeVisible();

    await act("Delete");
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click(hold);
    await expect(page.getByText("No matching users")).toBeVisible();

    await page.goto("/admin/audit");
    await expect(page.getByText(`Deleted user ${account.email}`)).toBeVisible();
    await context.close();
});

test("another site can't delete a user with an admin's session", async ({ page }) => {
    const [target] = await sql<{ id: string }>('SELECT id FROM "user" WHERE email = $1', [
        member.email,
    ]);

    const response = await page.request.post("/api/auth/admin/remove-user", {
        data: { userId: target!.id },
        headers: { origin: "https://evil.example" },
    });

    expect(response.status()).toBe(403);

    // Memberships go before the account does, so the refusal must come before that too.
    const memberships = await sql("SELECT id FROM member WHERE user_id = $1", [target!.id]);

    expect(memberships).toHaveLength(1);
});

test("deleting the only user of the last page goes back a page", async ({ page }) => {
    await sql(
        `INSERT INTO "user" (id, name, email, created_at)
         SELECT 'pager-' || n, 'Pager ' || n, 'pager-' || n || '@example.test', now() - n * interval '1 day'
         FROM generate_series(1, 26) n`,
    );
    await page.goto("/admin/users?q=pager-&page=2");
    await page.getByRole("button", { name: "Actions for Pager 26" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click(hold);

    await expect(page.getByText("pager-1@example.test")).toBeVisible();
    await expect(page).not.toHaveURL(/page=2/u);

    // A link saved before then still points at the page that's gone.
    await page.goto("/admin/users?q=pager-&page=2");
    await page.getByRole("button", { name: "Go to first page" }).click();
    await expect(page.getByText("pager-1@example.test")).toBeVisible();
    await sql(`DELETE FROM "user" WHERE id LIKE 'pager-%'`);
});
