import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { K3sContainer, type StartedK3sContainer } from "@testcontainers/k3s";
import YAML from "yaml";
import { resourcePath, rpc, sql } from "./fixtures";

// A real k3s cluster (no Traefik, so no Gateway API), reached with the shipped ServiceAccount.
let k3s: StartedK3sContainer;

let server = "";

let certificate = "";

let token = "";

const dialog = (page: Page) => page.getByRole("dialog");

// The canvas bar's Deploy, not the Deploy section of a resource's settings.
const deployButton = (page: Page) =>
    page.locator("header").getByRole("button", { name: "Deploy", exact: true });

async function kubectl(...args: string[]) {
    const { output, exitCode } = await k3s.exec(["kubectl", ...args]);

    if (exitCode !== 0) throw new Error(`kubectl ${args.join(" ")}: ${output}`);

    return output.trim();
}

test.beforeAll(async () => {
    test.setTimeout(240_000);

    k3s = await new K3sContainer("rancher/k3s:v1.31.2-k3s1")
        .withCommand([
            "server",
            "--disable=traefik",
            "--kubelet-arg=eviction-hard=imagefs.available<1%,nodefs.available<1%",
        ])
        .start();

    const cluster = YAML.parse(k3s.getKubeConfig()).clusters[0].cluster;

    await k3s.copyContentToContainer([
        {
            content: await readFile(
                resolve(import.meta.dirname, "../../packages/kubernetes/src/service-account.yaml"),
            ),
            target: "/tmp/clowder.yaml",
        },
    ]);
    await kubectl("apply", "-f", "/tmp/clowder.yaml");

    while (!token) {
        const encoded = await kubectl(
            "-n",
            "clowder-system",
            "get",
            "secret",
            "clowder-token",
            "-o",
            "jsonpath={.data.token}",
        );

        token = Buffer.from(encoded, "base64").toString();

        if (!token) await new Promise((done) => setTimeout(done, 500));
    }

    server = cluster.server;
    certificate = Buffer.from(cluster["certificate-authority-data"], "base64").toString();
});

test.afterAll(async () => {
    await k3s?.stop();
});

test("a Kubernetes cluster is connected in a dialog, runs an image and streams its logs", async ({
    page,
}) => {
    test.setTimeout(300_000);

    const name = `Kubernetes ${Date.now()}`;

    await page.goto("/clusters");
    await page.getByRole("button", { name: "Create cluster" }).click();
    await page.getByRole("menuitem", { name: "Connect Kubernetes cluster" }).click();

    const connect = dialog(page);
    await connect.getByLabel("Name").fill(name);
    await connect.getByLabel("API server URL").fill(server);
    await connect.getByLabel("CA certificate").fill(certificate);
    await connect.getByRole("textbox", { name: "Token", exact: true }).fill(token);
    await connect.getByRole("button", { name: "Connect Cluster" }).click();
    await expect(connect).toHaveCount(0);

    // Clusters left by other specs can push the new one off the first page.
    await page.getByLabel("Search clusters").fill(name);
    await expect(page.getByRole("row").filter({ hasText: name })).toContainText("Healthy");

    const [cluster] = await sql<{ id: string }>("SELECT id FROM clusters WHERE name = $1", [name]);

    // Its overview shows what the API server reports; this k3s has no Gateway API.
    await page.goto(`/clusters/${cluster!.id}`);
    await expect(
        page.getByRole("listitem").filter({ hasText: "Domains: Needs the Gateway API" }),
    ).toBeVisible();

    const project = await rpc(page, "projects/createProject", {
        name: `Kubernetes project ${Date.now()}`,
        clusterId: cluster!.id,
    });

    // The empty project's palette offers what makes manifests.
    await page.goto(`/projects/${project.id}/canvas`);
    await expect(page.getByRole("option", { name: "Git Repository" })).toHaveCount(0);
    await page.getByRole("option", { name: "Docker Image" }).click();
    await page.getByRole("combobox").fill("traefik/whoami:v1.10");
    await page.getByRole("option", { name: "traefik/whoami:v1.10" }).first().click();

    const run = dialog(page);
    await expect(run.getByLabel("Name")).toHaveValue("whoami");
    await run.getByLabel("Port").fill("80");
    await run.getByRole("button", { name: "Create" }).click();
    await expect(run).toHaveCount(0);

    const [resource] = await sql<{ id: string; draft_spec: string }>(
        "SELECT id, draft_spec FROM resources WHERE project_id = $1",
        [project.id!],
    );

    expect(resource?.draft_spec).toContain("kind: Service");

    await page.goto(resourcePath(project.id!, resource!.id));
    await expect(page.getByRole("tab", { name: "Manifests" })).toBeVisible();

    // Variables edit the container's env in the manifests.
    await page.getByRole("tab", { name: "Variables" }).click();
    await page.getByRole("button", { name: "New Variable" }).click();

    const variable = dialog(page);
    await variable.getByLabel("Name").fill("WHOAMI_NAME");
    await variable.getByLabel("Value").fill("clowder");
    await variable.getByRole("button", { name: "Add" }).click();
    await expect(variable).toHaveCount(0);
    await expect(page.getByText("WHOAMI_NAME")).toBeVisible();

    const [edited] = await sql<{ draft_spec: string }>(
        "SELECT draft_spec FROM resources WHERE id = $1",
        [resource!.id],
    );

    expect(edited?.draft_spec).toMatch(/- name: WHOAMI_NAME\n\s+value: clowder/u);

    // Settings add a PersistentVolumeClaim and mount it.
    await page.getByRole("tab", { name: "Settings" }).click();
    await page.getByRole("button", { name: "Volume", exact: true }).click();

    const volume = dialog(page);
    await volume.getByLabel("Name").fill("data");
    await volume.getByLabel("Mount path").fill("/data");
    await volume.getByRole("button", { name: "Add Volume" }).click();
    await expect(volume).toHaveCount(0);
    await expect(page.getByText("/data", { exact: true })).toBeVisible();

    await deployButton(page).click();
    await expect
        .poll(
            async () =>
                (
                    await sql<{ status: string }>(
                        "SELECT status FROM deployments WHERE resource_id = $1",
                        [resource!.id],
                    )
                )[0]?.status,
            { timeout: 180_000 },
        )
        .toBe("ready");

    expect(
        await kubectl("-n", `clowder-${project.id}`, "get", "deployment,service", "-o", "name"),
    ).toBe("deployment.apps/whoami\nservice/whoami");
    expect(await kubectl("-n", `clowder-${project.id}`, "get", "pvc", "data", "-o", "name")).toBe(
        "persistentvolumeclaim/data",
    );

    // The panel's logs follow the pod live.
    await page.goto(resourcePath(project.id!, resource!.id, "logs"));
    await expect(page.getByText("Starting up on port 80").first()).toBeVisible({
        timeout: 30_000,
    });
});
