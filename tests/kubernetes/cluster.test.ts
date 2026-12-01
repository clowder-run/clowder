import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DeploymentError, type DeploymentAttempt } from "@clowder/db/deployments";
import { K3sContainer, type StartedK3sContainer } from "@testcontainers/k3s";
import YAML from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { checkCluster } from "../../packages/kubernetes/src/check";
import {
    KubernetesApiError,
    kubernetesClient,
    type KubernetesCredentials,
} from "../../packages/kubernetes/src/client";
import { deployToKubernetes } from "../../packages/kubernetes/src/deploy";
import { projectNamespace } from "../../packages/kubernetes/src/manifests";
import { podLogLines, resourcePods } from "../../packages/kubernetes/src/pods";

// A real k3s cluster (Traefik disabled, so no Gateway API), reached with the shipped ServiceAccount.
let k3s: StartedK3sContainer;

let credentials: KubernetesCredentials;

async function kubectl(...args: string[]) {
    const { output, exitCode } = await k3s.exec(["kubectl", ...args]);

    if (exitCode !== 0) throw new Error(`kubectl ${args.join(" ")}: ${output}`);

    return output.trim();
}

beforeAll(async () => {
    k3s = await new K3sContainer("rancher/k3s:v1.31.2-k3s1")
        .withCommand([
            "server",
            "--disable=traefik",
            // A nearly full host disk would taint the node with disk pressure mid-run.
            "--kubelet-arg=eviction-hard=imagefs.available<1%,nodefs.available<1%",
        ])
        .start();

    const kubeconfig = YAML.parse(k3s.getKubeConfig());
    const cluster = kubeconfig.clusters[0].cluster;

    await k3s.copyContentToContainer([
        {
            content: await readFile(
                resolve(import.meta.dirname, "../../packages/kubernetes/src/service-account.yaml"),
            ),
            target: "/tmp/clowder.yaml",
        },
    ]);
    await kubectl("apply", "-f", "/tmp/clowder.yaml");

    // The token controller fills the Secret shortly after it's created.
    let token = "";

    while (!token) {
        token = await kubectl(
            "-n",
            "clowder-system",
            "get",
            "secret",
            "clowder-token",
            "-o",
            "jsonpath={.data.token}",
        );

        if (!token) await new Promise((done) => setTimeout(done, 500));
    }

    credentials = {
        server: cluster.server,
        token: Buffer.from(token, "base64").toString(),
        certificate: Buffer.from(cluster["certificate-authority-data"], "base64").toString(),
    };
}, 240_000);

afterAll(async () => {
    await k3s?.stop();
});

function attempt(spec: string, resourceId: string) {
    const logs: string[] = [];

    const value: DeploymentAttempt = {
        deploymentId: randomUUID(),
        clusterId: "k3s",
        resourceId,
        spec,
        signal: AbortSignal.timeout(150_000),
        log: async (text) => {
            logs.push(text);
        },
        setStep: () => {},
        acquire: async () => {},
        setProgress: async () => {},
    };

    return { attempt: value, logs };
}

const busybox = (name: string) => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      terminationGracePeriodSeconds: 0
      containers:
        - name: main
          image: busybox:1.37
          command: ["sh", "-c", "echo hello from clowder; sleep 3600"]
`;

const service = `apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  selector:
    app: web
  ports:
    - port: 80
`;

const claim = `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 1Mi
`;

describe("cluster check", () => {
    it("accepts the shipped ServiceAccount and reports the missing Gateway API", async () => {
        const check = await checkCluster(kubernetesClient(credentials));

        expect(check.version).toContain("k3s");
        expect(check.missing).toEqual([]);
        expect(check.gatewayApi).toBe(false);
    });

    it("lists what a token without the role can't do", async () => {
        await kubectl("-n", "clowder-system", "create", "serviceaccount", "nobody");
        const token = await kubectl("-n", "clowder-system", "create", "token", "nobody");

        const { missing } = await checkCluster(kubernetesClient({ ...credentials, token }));

        expect(missing).toContain("patch apps/deployments");
        expect(missing).toContain("get pods/log");
    });

    it("notices a role that can apply Deployments but not list them", async () => {
        await kubectl(
            "create",
            "clusterrole",
            "partial",
            "--verb=get,patch,delete",
            "--resource=deployments.apps",
        );
        await kubectl("-n", "clowder-system", "create", "serviceaccount", "partial");
        await kubectl(
            "create",
            "clusterrolebinding",
            "partial",
            "--clusterrole=partial",
            "--serviceaccount=clowder-system:partial",
        );
        const token = await kubectl("-n", "clowder-system", "create", "token", "partial");

        const { missing } = await checkCluster(kubernetesClient({ ...credentials, token }));

        expect(missing).toContain("list apps/deployments");
        expect(missing).not.toContain("get apps/deployments");
        expect(missing).not.toContain("patch apps/deployments");
    });

    it("rejects a wrong token and an API server it can't verify", async () => {
        await expect(
            checkCluster(kubernetesClient({ ...credentials, token: "wrong" })),
        ).rejects.toThrow(KubernetesApiError);
        await expect(
            checkCluster(kubernetesClient({ ...credentials, certificate: null })),
        ).rejects.toThrow();
    });
});

describe("deploying manifests", () => {
    const client = () => kubernetesClient(credentials);
    const namespace = projectNamespace(randomUUID());
    const resourceId = randomUUID();
    const first = [busybox("web"), service, claim].join("---\n");

    it("creates the namespace, applies the objects and waits for the rollout", async () => {
        const { attempt: deploy, logs } = attempt(first, resourceId);

        await deployToKubernetes(deploy, client(), namespace);

        expect(logs).toContain("Deployment/web is ready.");
        expect(await kubectl("-n", namespace, "get", "service", "web", "-o", "name")).toBe(
            "service/web",
        );

        const [pod] = await resourcePods(client(), namespace, resourceId);
        const lines = [];

        for await (const line of podLogLines(client(), namespace, pod!.metadata.name))
            lines.push(line);

        expect(lines).toContain("hello from clowder");
    }, 180_000);

    it("redeploys idempotently, then prunes what the manifests dropped but keeps volumes", async () => {
        await deployToKubernetes(attempt(first, resourceId).attempt, client(), namespace);

        const renamed = busybox("app");
        const { attempt: deploy, logs } = attempt(renamed, resourceId);

        await deployToKubernetes(deploy, client(), namespace);

        expect(logs).toContain("Removing Deployment/web: it is no longer in the manifests.");
        expect(logs).toContain("Removing Service/web: it is no longer in the manifests.");
        // Pruning waits for the old pods to stop before the replacement is applied.
        expect(await kubectl("-n", namespace, "get", "pods", "-l", "app=web", "-o", "name")).toBe(
            "",
        );
        expect(await kubectl("-n", namespace, "get", "deployments", "-o", "name")).toBe(
            "deployment.apps/app",
        );
        expect(await kubectl("-n", namespace, "get", "pvc", "-o", "name")).toBe(
            "persistentvolumeclaim/data",
        );
    }, 180_000);

    it("prunes an applied object its manifest gave an owner, but not controller-made children", async () => {
        const ownNamespace = projectNamespace(randomUUID());
        const owner = randomUUID();
        const config = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: owner\n";

        await deployToKubernetes(attempt(config, owner).attempt, client(), ownNamespace);

        const uid = await kubectl(
            "-n",
            ownNamespace,
            "get",
            "configmap",
            "owner",
            "-o",
            "jsonpath={.metadata.uid}",
        );

        const owned = busybox("owned").replace(
            "metadata:\n  name: owned\n",
            `metadata:\n  name: owned\n  ownerReferences:\n    - apiVersion: v1\n      kind: ConfigMap\n      name: owner\n      uid: ${uid}\n`,
        );

        const withOwned = [config, owned].join("---\n");
        const removals = (logs: string[]) => logs.filter((line) => line.startsWith("Removing"));

        await deployToKubernetes(attempt(withOwned, owner).attempt, client(), ownNamespace);

        // Its ReplicaSet and pod now exist and carry the label too, but Clowder didn't apply them.
        const again = attempt(withOwned, owner);

        await deployToKubernetes(again.attempt, client(), ownNamespace);
        expect(removals(again.logs)).toEqual([]);

        const dropped = attempt(config, owner);

        await deployToKubernetes(dropped.attempt, client(), ownNamespace);
        expect(removals(dropped.logs)).toEqual([
            "Removing Deployment/owned: it is no longer in the manifests.",
        ]);
        expect(await kubectl("-n", ownNamespace, "get", "deployments", "-o", "name")).toBe("");
    }, 180_000);

    it("prunes what a failed deploy left behind, even when no manifest names its kind", async () => {
        const ownNamespace = projectNamespace(randomUUID());
        const owner = randomUUID();
        const settings = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n";

        const invalidService =
            "apiVersion: v1\nkind: Service\nmetadata:\n  name: broken\nspec:\n  ports:\n    - port: nope\n";

        await deployToKubernetes(attempt(settings, owner).attempt, client(), ownNamespace);

        // Applies the Deployment, then fails on the Service.
        await expect(
            deployToKubernetes(
                attempt([busybox("orphan"), invalidService].join("---\n"), owner).attempt,
                client(),
                ownNamespace,
            ),
        ).rejects.toThrow("Couldn't apply Service/broken");
        expect(await kubectl("-n", ownNamespace, "get", "deployments", "-o", "name")).toBe(
            "deployment.apps/orphan",
        );

        const { attempt: deploy, logs } = attempt(settings, owner);

        await deployToKubernetes(deploy, client(), ownNamespace);

        expect(logs).toContain("Removing Deployment/orphan: it is no longer in the manifests.");
        expect(await kubectl("-n", ownNamespace, "get", "deployments", "-o", "name")).toBe("");
        expect(
            await kubectl("-n", ownNamespace, "get", "configmap", "settings", "-o", "name"),
        ).toBe("configmap/settings");
    }, 180_000);

    it("refuses objects owned by another resource or created by hand", async () => {
        const other = attempt(busybox("app"), randomUUID());

        await expect(deployToKubernetes(other.attempt, client(), namespace)).rejects.toThrow(
            "Deployment/app already belongs to another resource in this project",
        );

        await kubectl("-n", namespace, "create", "configmap", "manual");

        const manual = attempt(
            "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: manual\n",
            resourceId,
        );

        await expect(deployToKubernetes(manual.attempt, client(), namespace)).rejects.toThrow(
            "ConfigMap/manual already exists",
        );
        expect(manual.logs.at(-1)).toContain("wasn't deployed by Clowder");
    });

    it.each([
        [
            "a cluster-scoped kind",
            "apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata:\n  name: admin2\n",
            "ClusterRole/admin2 is cluster-scoped",
        ],
        [
            "a kind the cluster doesn't serve",
            "apiVersion: gateway.networking.k8s.io/v1\nkind: HTTPRoute\nmetadata:\n  name: web\n",
            "doesn't serve HTTPRoute in gateway.networking.k8s.io/v1",
        ],
    ])("rejects %s before applying anything", async (_, spec, message) => {
        const { attempt: deploy } = attempt(spec, randomUUID());

        const error = await deployToKubernetes(deploy, client(), namespace).catch(
            (caught: Error) => caught,
        );

        expect(error).toBeInstanceOf(DeploymentError);
        expect(error?.message).toContain(message);
    });

    it("fails a Deployment that can't roll out and says why", async () => {
        const broken = busybox("broken")
            .replace("busybox:1.37", "clowder.invalid/missing:1")
            .replace("spec:\n  selector", "spec:\n  progressDeadlineSeconds: 10\n  selector");

        const { attempt: deploy } = attempt(broken, randomUUID());

        await expect(
            deployToKubernetes(deploy, client(), projectNamespace(randomUUID())),
        ).rejects.toThrow(
            /Deployment\/broken didn't roll out: broken-.*(ErrImagePull|ImagePullBackOff)/u,
        );
    }, 120_000);
});
