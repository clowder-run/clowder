import { expect, test } from "@playwright/test";
import { sql } from "./fixtures";

test("a channel is added, changed, paused and removed", async ({ page }) => {
    const name = `Hooks ${Date.now()}`;
    const dialog = page.getByRole("dialog");
    const row = page.getByRole("row", { name: new RegExp(name, "u") });

    async function act(action: string) {
        await row.getByRole("button", { name: /^Actions for/u }).click();
        await page.getByRole("menuitem", { name: action }).click();
    }

    await page.goto("/notifications");
    await page.getByRole("button", { name: "Add channel" }).click();
    await dialog.getByRole("button", { name: "Webhook" }).click();
    await dialog.getByLabel("Name").fill(name);
    await dialog.getByLabel("URL").fill("https://localhost/hook");
    await dialog.getByRole("button", { name: "Add channel" }).click();

    // It's tested right away, and Clowder never calls itself.
    await expect(row).toContainText("Failing");
    await expect(row).toContainText("an address Clowder won't call");

    // A click anywhere on the row opens it.
    await row.getByText("Webhook", { exact: true }).click();
    await dialog.getByLabel("Name").fill(`${name} renamed`);
    await dialog
        .getByRole("group", { name: "Backups" })
        .getByRole("button", { name: "Recovered" })
        .click();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByLabel("Name")).toHaveCount(0);
    await expect(row).toContainText(`${name} renamed`);
    await expect(row).toContainText("Backups failed");
    await expect(row).not.toContainText("Backups failed, recovered");

    await act("Pause");
    await expect(row).toContainText("Paused");
    await act("Resume");
    await expect(row).toContainText("Failing");

    await act("Remove");
    const confirm = page.getByRole("alertdialog");
    // What a screen reader sends, which can't hold a button.
    await confirm.getByRole("button", { name: "Remove" }).dispatchEvent("click");
    await expect(confirm).toHaveCount(0);
    await expect(row).toHaveCount(0);
    expect(
        await sql("SELECT id FROM notification_channels WHERE name LIKE $1", [`${name}%`]),
    ).toEqual([]);
});
