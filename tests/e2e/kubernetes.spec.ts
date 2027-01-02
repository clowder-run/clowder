import { expect, test, type Page } from "@playwright/test";
import type { StartedK3sContainer } from "@testcontainers/k3s";
import { startK3s } from "../k3s";
import { resourcePath, rpc, sql } from "./fixtures";

let k3s: StartedK3sContainer;

let server = "";

let certificate = "";

let token = "";

let kubectl: (...args: string[]) => Promise<string>;

const dialog = (page: Page) => page.getByRole("dialog");

// The canvas bar's Deploy, not the Deploy section of a resource's settings.
const deployButton = (page: Page) =>
    page.locator("header").getByRole("button", { name: "Deploy", exact: true });

test.beforeAll(async () => {
    test.setTimeout(240_000);

    ({
        k3s,
        kubectl,
        credentials: { server, certificate, token },
    } = await startK3s());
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
    await page.getByRole("button", { name: "Add cluster" }).click();
    await page.getByRole("radio", { name: "Kubernetes" }).click();

    const connect = dialog(page);

    // Limited access is the default: no command, YAML or submit while no namespaces are listed.
    await expect(connect.getByLabel("Run this where kubectl reaches the cluster")).toHaveCount(0);
    await expect(connect.getByRole("button", { name: "Copy clowder.yaml" })).toHaveCount(0);
    await connect.getByRole("textbox", { name: /^Name\b/u }).fill(name);
    await connect.getByLabel("API server URL").fill(server);
    await connect.getByLabel("CA certificate").fill(certificate);
    const tokenField = connect.getByRole("textbox", { name: "Token", exact: true });
    await tokenField.fill(token);
    await expect(connect.getByRole("button", { name: "Connect cluster" })).toBeDisabled();

    // Cluster-wide access is an explicit opt-in and clears any token entered before switching.
    await connect.getByRole("button", { name: "Every namespace" }).click();
    await expect(connect.getByText("Grants a cluster-wide role")).toBeVisible();
    await expect(tokenField).toHaveValue("");
    await expect(connect.getByText("Access changed.")).toBeVisible();
    await expect(
        connect.getByLabel("Run this where kubectl reaches the cluster", { exact: true }),
    ).toHaveValue(/kind: ClusterRoleBinding/u);
    await expect(connect.getByRole("button", { name: "Copy clowder.yaml" })).toBeVisible();

    await tokenField.fill(token);
    await connect.getByRole("button", { name: "Connect cluster" }).click();
    await expect(connect).toHaveCount(0);

    // Clusters left by other specs can push the new one off the first page.
    await page.getByLabel("Search clusters").fill(name);
    await expect(page.getByRole("row").filter({ hasText: name })).toContainText("Healthy");

    const [cluster] = await sql<{ id: string }>("SELECT id FROM clusters WHERE name = $1", [name]);

    // Its overview shows what the API server reports; this k3s has no Gateway API.
    await page.goto(`/clusters/${cluster!.id}`);
    await expect(page.getByRole("row").filter({ hasText: "control-plane" })).toContainText("Ready");
    await expect(page.getByRole("tab", { name: "Backups" })).toHaveCount(0);
    await page
        .getByRole("listitem")
        .filter({ hasText: "Some features are off" })
        .getByRole("link", { name: "Open settings" })
        .click();
    await expect(
        page.getByRole("listitem").filter({ hasText: "Domains: Needs the Gateway API" }),
    ).toBeVisible();

    const project = await rpc(page, "projects/createProject", {
        name: `Kubernetes project ${Date.now()}`,
        clusterId: cluster!.id,
    });

    // The empty project's palette offers what makes manifests, not Compose services.
    await page.goto(`/projects/${project.id}/canvas`);
    await expect(page.getByRole("option", { name: "Docker image" })).toBeVisible();
    await expect(page.getByRole("option", { name: "Empty service" })).toHaveCount(0);
    await page.getByRole("option", { name: "Docker image" }).click();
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
    await page.getByRole("button", { name: "New variable" }).click();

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
    await volume.getByRole("button", { name: "Add volume" }).click();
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

// After the test above, since it takes the cluster-wide role away from the shared ServiceAccount.
test("a Kubernetes cluster limited to some namespaces offers only those", async ({ page }) => {
    const suffix = Date.now();
    const name = `Limited ${suffix}`;
    const [prod, staging, dev] = ["prod", "staging", "dev"].map((prefix) => `${prefix}-${suffix}`);

    // Pre-create `prod` with a Pod Security label (which must stay untouched) and `dev` for editing
    // later; leave `staging` absent so the generated connect command creates it.
    for (const namespace of [prod!, dev!]) await kubectl("create", "namespace", namespace);

    await kubectl("label", "namespace", prod!, "pod-security.kubernetes.io/enforce=baseline");

    // What someone does with a command the dashboard shows.
    const run = async (label: string) => {
        const command = await dialog(page).getByLabel(label, { exact: true }).inputValue();
        const { exitCode, output } = await k3s.exec(["sh", "-c", command]);

        expect(exitCode, output).toBe(0);

        return output;
    };

    await page.goto("/clusters");
    await page.getByRole("button", { name: "Add cluster" }).click();
    await page.getByRole("radio", { name: "Kubernetes" }).click();

    const connect = dialog(page);
    await expect(connect.getByLabel("Run this where kubectl reaches the cluster")).toHaveCount(0);
    await expect(connect.getByRole("button", { name: "Copy clowder.yaml" })).toHaveCount(0);
    await connect.getByLabel("Namespaces").fill("kube-system");
    await expect(connect.getByText("Not a usable namespace: kube-system")).toBeVisible();
    await expect(connect.getByLabel("Run this where kubectl reaches the cluster")).toHaveCount(0);
    await expect(connect.getByRole("button", { name: "Copy clowder.yaml" })).toHaveCount(0);

    // A token from a command for other namespaces may reach more than those listed now.
    const tokenField = connect.getByRole("textbox", { name: "Token", exact: true });
    await tokenField.fill(token);
    await connect.getByLabel("Namespaces").fill(`${prod}, ${staging}`);
    await expect(tokenField).toHaveValue("");
    await expect(connect.getByText("The namespaces changed.")).toBeVisible();

    const output = await run("Run this where kubectl reaches the cluster");

    expect(output).toContain("token=");
    // The command created `staging` and left `prod`'s existing Pod Security label intact.
    expect(
        await kubectl(
            "get",
            "namespace",
            prod!,
            "-o",
            "jsonpath={.metadata.labels['pod-security\\.kubernetes\\.io/enforce']}",
        ),
    ).toBe("baseline");
    expect(await kubectl("get", "namespace", staging!, "-o", "name")).toBe(`namespace/${staging}`);

    // The kubeconfig's server is k3s's own loopback address.
    await connect.getByLabel("Its output").evaluate((field, text) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text", text);
        field.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
    }, output);
    await expect(connect.getByText("Change 127.0.0.1 or localhost")).toBeVisible();
    await connect.getByRole("textbox", { name: /^Name\b/u }).fill(name);
    await connect.getByLabel("API server URL").fill(server);
    await connect.getByLabel("CA certificate").fill(certificate);
    await connect.getByRole("textbox", { name: "Token", exact: true }).fill(token);

    // The cluster-wide binding from before would leave the token unlimited.
    await connect.getByRole("button", { name: "Connect cluster" }).click();
    await expect(connect.getByText("kubectl delete clusterrolebinding clowder")).toBeVisible();
    await kubectl("delete", "clusterrolebinding", "clowder");
    await connect.getByRole("button", { name: "Connect cluster" }).click();
    await expect(connect).toHaveCount(0);

    const [cluster] = await sql<{ id: string }>("SELECT id FROM clusters WHERE name = $1", [name]);

    const project = await rpc(page, "projects/createProject", {
        name: `Limited project ${suffix}`,
        clusterId: cluster!.id,
        namespace: prod!,
    });

    // A new environment picks among the free ones.
    await page.goto(`/projects/${project.id}/canvas`);
    await page.getByRole("button", { name: "Switch environment" }).click();
    await page.getByRole("menuitem", { name: "New environment" }).click();

    const environment = dialog(page);
    await environment.getByRole("textbox", { name: /^Name\b/u }).fill("staging");
    await expect(environment.getByRole("button", { name: "Create" })).toBeDisabled();
    await environment.getByRole("combobox", { name: "Namespace" }).click();
    await expect(page.getByRole("option", { name: prod! })).toBeDisabled();
    await page.getByRole("option", { name: staging! }).click();
    await environment.getByRole("button", { name: "Create" }).click();
    await expect(environment).toHaveCount(0);

    // Its settings swap a free namespace for another, with the commands for both.
    await page.goto(`/clusters/${cluster!.id}?tab=settings`);
    await expect(page.getByText(`Limited project ${suffix} / staging`)).toBeVisible();
    await page.getByRole("button", { name: "Edit", exact: true }).click();

    const edit = dialog(page);
    await edit.getByLabel("Namespaces").fill(`${prod}, ${dev}`);
    await expect(edit.getByText(`${staging} is used by`)).toBeVisible();
    await edit.getByLabel("Namespaces").fill(`${prod}, ${staging}, ${dev}`);
    await run("Run this before saving, to let Clowder in");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit).toHaveCount(0);

    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await edit.getByLabel("Namespaces").fill(`${prod}, ${staging}`);
    await edit.getByRole("button", { name: "Save" }).click();
    await run("Saved. Run this to take away Clowder's access");
    await edit.getByRole("button", { name: "Done" }).click();
    await expect(page.getByText(dev!)).toHaveCount(0);
});
