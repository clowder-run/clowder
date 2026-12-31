import { expect, test } from "@playwright/test";
import { hold, ids, receivedComposes, rpc } from "./fixtures";

test("CPU and memory limits of a service go to its draft, and a sandbox's deploy it again", async ({
    page,
}) => {
    await page.goto("/projects");

    const { id: projectId } = await rpc(page, "projects/createProject", {
        name: `Limits ${Date.now()}`,
        clusterId: ids.mainCluster,
    });

    const { id: resourceId } = await rpc(page, "resources/createResource", {
        projectId,
        name: "web",
        type: "compose",
    });

    await rpc(page, "resources/updateComposeSpec", {
        projectId,
        resourceId,
        spec: "services:\n  app:\n    image: nginx:alpine\n",
        expectedSpec: null,
        expectedSource: null,
    });

    await page.goto(`/projects/${projectId}/canvas?node=${resourceId}&tab=settings`);

    const limits = page.getByRole("region", { name: "Limits" });
    const save = limits.getByRole("button", { name: "Save" });

    // A bare number would be bytes, so the unit is required.
    await limits.getByLabel("Memory").fill("512");
    await save.click();
    await expect(save).toBeEnabled();
    await limits.getByLabel("Memory").fill("512m");
    await limits.getByLabel("CPU").fill("0.5");
    await save.click();
    await expect(save).toBeDisabled();
    await page.reload();
    await expect(limits.getByLabel("CPU")).toHaveValue("0.5");
    await expect(limits.getByLabel("Memory")).toHaveValue("512m");

    const slug = `limits-${Date.now()}`;

    const { id: sandboxId } = await rpc(page, "sandboxes/create", {
        projectId,
        slug,
        // Pinned, so no registry is asked.
        image: `debian:stable-slim@sha256:${"a".repeat(64)}`,
        password: "e2e-sandbox-password",
    });

    await page.goto(`/projects/${projectId}/canvas?node=${sandboxId}&tab=settings`);
    await expect(limits.getByLabel("CPU")).toBeEnabled();
    await limits.getByLabel("CPU").fill("2");
    await save.click();

    const confirm = page.getByRole("alertdialog");

    // Cancelling keeps what was typed.
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(limits.getByLabel("CPU")).toHaveValue("2");
    await save.click();
    await confirm.getByRole("button", { name: "Hold to change limits" }).click(hold);
    await expect(confirm).toHaveCount(0);
    await expect
        .poll(async () => (await receivedComposes()).at(-1))
        .toMatch(new RegExp(`sandbox-${slug}:[\\s\\S]*cpus: 2\\n`, "u"));
    await expect(limits.getByLabel("CPU")).toBeEnabled();
    await expect(limits.getByLabel("CPU")).toHaveValue("2");
    await expect(save).toBeDisabled();
});
