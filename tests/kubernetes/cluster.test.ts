import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { kubernetesCredentials, setKubernetesClusterCheck } from "@clowder/db/clusters";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Context } from "../../packages/api/src/context";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { environmentsRouter } from "../../packages/api/src/routers/environments";
import { projectsRouter } from "../../packages/api/src/routers/projects";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { volumesRouter } from "../../packages/api/src/routers/volumes";
import { deployResource } from "../../packages/workflows/src/deploy-resource";
import { runHealthCheck } from "../../packages/workflows/src/health-check";
import { kubernetesClusters } from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";
import { insertUserWithOrganization } from "../users";
import { startK3s } from "../k3s";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DeploymentError, type DeploymentAttempt } from "@clowder/db/deployments";
import type { StartedK3sContainer } from "@testcontainers/k3s";
import YAML from "yaml";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
    bindNamespacesCommand,
    connectCommand,
    limitServiceAccount,
    unbindNamespacesCommand,
} from "../../apps/web/src/lib/kubernetes-connect";
import { checkCluster } from "../../packages/kubernetes/src/check";
import { loadBalancersWork } from "../../packages/kubernetes/src/databases";
import {
    KubernetesApiError,
    kubernetesClient,
    type KubernetesClient,
    type KubernetesCredentials,
} from "../../packages/kubernetes/src/client";
import { deployToKubernetes, removeFromKubernetes } from "../../packages/kubernetes/src/deploy";
import { applyObject, ensureNamespace } from "../../packages/kubernetes/src/apply";
import {
    parseManifests,
    prepareObjects,
    environmentNamespace,
    type KubernetesObject,
} from "../../packages/kubernetes/src/manifests";
import { podRun, podShell } from "../../packages/kubernetes/src/exec";
import { podLogLines, resourcePods, runningPod } from "../../packages/kubernetes/src/pods";
import { terminalRouter } from "../../packages/api/src/routers/terminal";
import { connect } from "node:net";
import { waitForRollout } from "../../packages/kubernetes/src/rollout";
import { runtimeContainers, setWorkloadsRunning } from "../../packages/kubernetes/src/runtime";
import * as v from "valibot";

let k3s: StartedK3sContainer;

let kubectl: (...args: string[]) => Promise<string>;

let credentials: KubernetesCredentials;

beforeAll(async () => {
    ({ k3s, kubectl, credentials } = await startK3s());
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

// Adds env to the container of `busybox`.
const withEnv = (manifest: string, env: Record<string, string>) =>
    `${manifest}          env:\n${Object.entries(env)
        .map(
            ([key, value]) =>
                `            - name: ${key}\n              value: ${JSON.stringify(value)}`,
        )
        .join("\n")}\n`;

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
    it("accepts the shipped ServiceAccount and reports what the cluster lacks", async () => {
        const check = await checkCluster(kubernetesClient(credentials));

        expect(check.version).toContain("k3s");
        expect(check.distribution).toBe("k3s");
        expect(check.missing).toEqual([]);
        expect(check.missingOptional).toEqual([]);
        expect(check.failed).toEqual([]);
        // local-path is the default StorageClass; no Traefik, so no Gateway API, and no components.
        // The role reads workloads everywhere, which is all the workloads view needs.
        expect(check.capabilities).toEqual({
            exec: true,
            volumes: true,
            gateways: false,
            ingress: false,
            observability: false,
            workloads: true,
        });
    });

    it("still accepts a role from before the optional permissions, without their features", async () => {
        const documents = YAML.parseAllDocuments(
            await readFile(
                resolve(import.meta.dirname, "../../packages/kubernetes/src/service-account.yaml"),
                "utf8",
            ),
        ).map((document) => document.toJSON());

        const role = documents.find((document) => document.kind === "ClusterRole");

        role.metadata.name = "clowder-before-capabilities";
        role.rules = role.rules.filter(
            (rule: { resources: string[] }) =>
                !["pods/exec", "storageclasses", "gateways", "ingressclasses"].some((resource) =>
                    rule.resources.includes(resource),
                ),
        );

        await k3s.copyContentToContainer([
            { content: YAML.stringify(role), target: "/tmp/older-role.yaml" },
        ]);
        await kubectl("apply", "-f", "/tmp/older-role.yaml");
        await kubectl("-n", "clowder-system", "create", "serviceaccount", "older");
        await kubectl(
            "create",
            "clusterrolebinding",
            "older",
            "--clusterrole=clowder-before-capabilities",
            "--serviceaccount=clowder-system:older",
        );
        const token = await kubectl("-n", "clowder-system", "create", "token", "older");

        const check = await checkCluster(kubernetesClient({ ...credentials, token }));

        expect(check.missing).toEqual([]);
        expect(check.missingOptional).toEqual([
            "get pods/exec",
            "create pods/exec",
            "list storage.k8s.io/storageclasses",
            "get gateway.networking.k8s.io/gateways",
            "list gateway.networking.k8s.io/gateways",
            "list networking.k8s.io/ingressclasses",
            "create services/proxy",
        ]);
        expect(check.capabilities).toMatchObject({ exec: false, volumes: false });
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

    it("turns off a feature, not the whole check, when its probe fails", async () => {
        const client = kubernetesClient(credentials);

        const probes = [
            "/apis/storage.k8s.io/",
            "/apis/gateway.networking.k8s.io/",
            "/ingressclasses",
            "/alloy",
        ];

        const broken = (path: string) =>
            probes.some((probe) => path.includes(probe))
                ? Promise.reject(new KubernetesApiError(500, "the probe broke"))
                : null;

        const check = await checkCluster({
            ...client,
            json: (schema, method, path, options) =>
                broken(path) ?? client.json(schema, method, path, options),
            send: (method, path, options) => broken(path) ?? client.send(method, path, options),
        });

        expect(check.missing).toEqual([]);
        expect(check.failed).toEqual(["volumes", "gateways", "ingress", "observability"]);
        expect(check.capabilities).toEqual({
            exec: true,
            volumes: false,
            gateways: false,
            ingress: false,
            observability: false,
            workloads: true,
        });
    });

    it("checks and deploys with a token limited to some namespaces", async () => {
        const nsA = `scoped-a-${randomUUID().slice(0, 8)}`;
        const nsB = `scoped-b-${randomUUID().slice(0, 8)}`;
        const nsOther = `scoped-other-${randomUUID().slice(0, 8)}`;

        await kubectl("create", "namespace", nsA);
        await kubectl("create", "namespace", nsB);
        await kubectl("create", "namespace", nsOther);

        // Beside the cluster-wide ServiceAccount the other tests use.
        const applyBeside = async (yaml: string) => {
            await k3s.copyContentToContainer([
                {
                    content: yaml
                        .replaceAll("clowder-system", "scoped-system")
                        .replace(
                            /(kind: ClusterRole\n(?:metadata:\n)? +name: clowder)\n/gu,
                            "$1-scoped\n",
                        ),
                    target: "/tmp/scoped.yaml",
                },
            ]);
            await kubectl("apply", "-f", "/tmp/scoped.yaml");
        };

        const shipped = (file: string) =>
            readFile(resolve(import.meta.dirname, "../../packages/kubernetes/src", file), "utf8");

        await applyBeside(limitServiceAccount(await shipped("service-account.yaml"), [nsA, nsB]));
        const token = await kubectl("-n", "scoped-system", "create", "token", "clowder");
        const scopedClient = kubernetesClient({ ...credentials, token });

        expect((await checkCluster(scopedClient)).missing).toContain("create namespaces");

        const limited = await checkCluster(scopedClient, undefined, [nsA, nsB]);

        expect(limited).toMatchObject({ missing: [], unlimited: false });
        expect(limited.capabilities).toMatchObject({ exec: true, volumes: false, ingress: false });

        expect((await checkCluster(scopedClient, undefined, [nsA, nsOther])).missing).toEqual([
            `deploy into ${nsOther}`,
        ]);

        // The cluster-wide token passes too, but nothing limits it.
        expect(await checkCluster(kubernetesClient(credentials), undefined, [nsA])).toMatchObject({
            missing: [],
            unlimited: true,
        });

        // It can't create namespaces, which deploying into one that exists doesn't need.
        const { attempt: deploy, logs } = attempt(busybox("scoped-web"), randomUUID());

        await deployToKubernetes(deploy, scopedClient, nsA);
        expect(logs).toContain("Deployment/scoped-web is ready.");

        // It can't see other namespaces' Services, so databases fall back to NodePorts.
        expect(await loadBalancersWork(scopedClient, "k3s")).toBe(false);

        // The optional role gives back volumes and domains, and still no other namespace.
        await applyBeside(await shipped("cluster-reads.yaml"));

        const withReads = await checkCluster(scopedClient, undefined, [nsA]);

        // Still optional: the monitoring proxy, and the workloads view's reads in every namespace.
        expect(withReads).toMatchObject({
            unlimited: false,
            missingOptional: [
                "create services/proxy",
                ...[
                    "pods",
                    "services",
                    "apps/deployments",
                    "apps/statefulsets",
                    "apps/daemonsets",
                    "batch/cronjobs",
                    "networking.k8s.io/ingresses",
                ].flatMap((resource) => [`get ${resource}`, `list ${resource}`]),
            ],
        });
        expect(withReads.capabilities).toMatchObject({ volumes: true, workloads: false });

        // Pod Security holds: the token can't lift it, and a refused deploy says why.
        await kubectl("label", "namespace", nsB, "pod-security.kubernetes.io/enforce=restricted");
        await expect(
            scopedClient.send("PATCH", `/api/v1/namespaces/${nsB}`, {
                contentType: "application/merge-patch+json",
                body: JSON.stringify({
                    metadata: { labels: { "pod-security.kubernetes.io/enforce": "privileged" } },
                }),
            }),
        ).rejects.toMatchObject({ status: 403 });
        await expect(
            deployToKubernetes(
                attempt(busybox("refused"), randomUUID()).attempt,
                scopedClient,
                nsB,
            ),
        ).rejects.toThrow(/Deployment\/refused didn't roll out: .*violates PodSecurity/u);

        // A webhook authorizer, as on GKE and EKS, leaves its grants out of the rules list.
        const unlisted = (client: KubernetesClient): KubernetesClient => ({
            ...client,
            json: async (schema, method, path, options) =>
                path.endsWith("/selfsubjectrulesreviews")
                    ? v.parse(schema, { status: { resourceRules: [], incomplete: true } })
                    : client.json(schema, method, path, options),
        });

        expect(await checkCluster(unlisted(scopedClient), undefined, [nsA])).toMatchObject({
            missing: [],
            unlimited: false,
        });
        expect(
            await checkCluster(unlisted(kubernetesClient(credentials)), undefined, [nsA]),
        ).toMatchObject({ unlimited: true });

        // Any cluster-wide grant on what Clowder deploys still reaches every namespace.
        const unlimited = async (expected: boolean) => {
            // The API server sees a binding come or go a moment later.
            await vi.waitFor(
                async () =>
                    expect(await checkCluster(scopedClient, undefined, [nsA])).toMatchObject({
                        missing: [],
                        unlimited: expected,
                    }),
                { timeout: 10_000, interval: 200 },
            );
        };

        for (const [verb, resource, expected] of [
            ["create", "deployments.apps", true],
            ["list", "secrets", true],
            ["get", "pods/exec", true],
            ["update", "configmaps", true],
            ["delete", "services", true],
            ["patch", "namespaces", true],
            ["list", "namespaces", false],
        ] as const) {
            await kubectl(
                "create",
                "clusterrole",
                "scoped-leftover",
                `--verb=${verb}`,
                `--resource=${resource}`,
            );
            await kubectl(
                "create",
                "clusterrolebinding",
                "scoped-leftover",
                "--clusterrole=scoped-leftover",
                "--serviceaccount=scoped-system:clowder",
            );
            await unlimited(expected);
            await kubectl("delete", "clusterrolebinding,clusterrole", "scoped-leftover");
            await unlimited(false);
        }
    }, 150_000);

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
    const namespace = environmentNamespace(randomUUID());
    const resourceId = randomUUID();
    const first = [busybox("web"), service, claim].join("---\n");

    it("creates the namespace, applies the objects and waits for the rollout", async () => {
        const { attempt: deploy, logs } = attempt(first, resourceId);

        await deployToKubernetes(deploy, client(), namespace);

        expect(logs).toContain("Deployment/web is ready.");
        expect(await kubectl("-n", namespace, "get", "service", "web", "-o", "name")).toBe(
            "service/web",
        );

        const [pod] = await resourcePods(client(), namespace, [resourceId]);
        const lines = [];

        for await (const line of podLogLines(client(), namespace, pod!.metadata.name))
            lines.push(line);

        expect(lines).toContain("hello from clowder");
    }, 180_000);

    it("runs commands and a shell in the resource's pod over websocket exec", async () => {
        const pod = await runningPod(client(), namespace, resourceId, ["web"], "web");
        const name = pod!.metadata.name;

        expect(await podRun(client(), namespace, name, "main", ["echo", "hi"], "")).toEqual({
            stdout: "hi\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
        });
        expect(
            await podRun(
                client(),
                namespace,
                name,
                "main",
                ["sh", "-c", "cat; echo oops >&2; exit 3"],
                "piped\n",
            ),
        ).toEqual({ stdout: "piped\n", stderr: "oops\n", exitCode: 3, truncated: false });

        const shell = await podShell(client(), namespace, name, "main", ["sh"], 100, 30);
        let output = "";

        shell.output.on("data", (chunk: Buffer) => (output += chunk.toString()));

        // The TTY takes the new size a moment after the resize frame.
        const until = async (text: string, input: string) => {
            for (let tries = 0; !output.includes(text) && tries < 20; tries++) {
                shell.write(input);
                await delay(500);
            }

            expect(output).toContain(text);
        };

        await until("30 100", "stty size\n");
        shell.resize(120, 40);
        await until("40 120", "stty size\n");

        const ended = new Promise((done) => shell.output.once("end", done));

        shell.write("exit\n");
        await ended;
    }, 60_000);

    it("redeploys idempotently, then prunes what the manifests dropped but keeps volumes", async () => {
        await deployToKubernetes(attempt(first, resourceId).attempt, client(), namespace);

        const renamed = busybox("app");
        const { attempt: deploy, logs } = attempt(renamed, resourceId);

        const kept: string[][] = [];

        // The dropped claim is reported, so the worker can keep it as a volume card.
        expect(
            await deployToKubernetes(deploy, client(), namespace, {}, false, {
                keep: async (claims) => {
                    kept.push(claims);
                },
                existing: async (ids) => new Set(ids),
            }),
        ).toEqual([]);
        expect(kept).toEqual([["data"]]);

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
        const ownNamespace = environmentNamespace(randomUUID());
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
        const ownNamespace = environmentNamespace(randomUUID());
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

    it("reuses a claim a deleted resource left, never one whose resource still exists", async () => {
        const ownNamespace = environmentNamespace(randomUUID());
        const owner = randomUUID();

        await deployToKubernetes(attempt(claim, randomUUID()).attempt, client(), ownNamespace);

        const deploy = (existing: (ids: string[]) => Promise<Set<string>>) =>
            deployToKubernetes(attempt(claim, owner).attempt, client(), ownNamespace, {}, false, {
                keep: async () => {},
                existing,
            });

        await expect(deploy(async (ids) => new Set(ids))).rejects.toThrow(
            "PersistentVolumeClaim/data already belongs to another resource",
        );
        expect(await deploy(async () => new Set())).toEqual(["data"]);
        expect(
            await kubectl(
                "-n",
                ownNamespace,
                "get",
                "pvc",
                "data",
                "-o",
                "jsonpath={.metadata.labels.clowder\\.run/resource}",
            ),
        ).toBe(owner);
    });

    it("uses an existing namespace it isn't allowed to create", async () => {
        await kubectl("create", "namespace", "team-b");
        await kubectl("-n", "clowder-system", "create", "serviceaccount", "viewer");
        await kubectl(
            "create",
            "clusterrolebinding",
            "viewer",
            "--clusterrole=view",
            "--serviceaccount=clowder-system:viewer",
        );
        const token = await kubectl("-n", "clowder-system", "create", "token", "viewer");
        const viewer = kubernetesClient({ ...credentials, token });

        await ensureNamespace(viewer, "team-b");
        await expect(ensureNamespace(viewer, "team-c")).rejects.toThrow("cannot create");
    });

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

        const deployed = deployToKubernetes(deploy, client(), namespace);

        await expect(deployed).rejects.toBeInstanceOf(DeploymentError);
        await expect(deployed).rejects.toThrow(message);
    });

    it("fails a Deployment that can't roll out and says why", async () => {
        const broken = busybox("broken")
            .replace("busybox:1.37", "clowder.invalid/missing:1")
            .replace("spec:\n  selector", "spec:\n  progressDeadlineSeconds: 10\n  selector");

        const { attempt: deploy } = attempt(broken, randomUUID());

        await expect(
            deployToKubernetes(deploy, client(), environmentNamespace(randomUUID())),
        ).rejects.toThrow(
            /Deployment\/broken didn't roll out: broken-.*(ErrImagePull|ImagePullBackOff)/u,
        );
    }, 120_000);

    it("takes over replicas left out of a deployed workload without restarting its pods", async () => {
        const ownNamespace = environmentNamespace(randomUUID());
        const owner = randomUUID();

        const deployments = {
            apiVersion: "apps/v1",
            kind: "Deployment",
            plural: "deployments",
            namespaced: true,
        };

        // Applied as before Clowder wrote `replicas`, so its apply doesn't own the field.
        const [prepared] = prepareObjects(parseManifests(busybox("old")), ownNamespace, owner);

        const old: KubernetesObject = JSON.parse(JSON.stringify(prepared), (key, value) =>
            key === "replicas" ? undefined : value,
        );

        await ensureNamespace(client(), ownNamespace);
        await applyObject(client(), deployments, old);
        expect(
            await waitForRollout(client(), deployments, ownNamespace, "old", 120_000),
        ).toMatchObject({ state: "ready" });

        const state = () =>
            kubectl(
                "-n",
                ownNamespace,
                "get",
                "deployment",
                "old",
                "-o",
                "jsonpath={.metadata.generation} {.spec.replicas}",
            );

        const pods = async () =>
            (await resourcePods(client(), ownNamespace, [owner])).map((pod) => pod.metadata.name);

        const before = await pods();

        expect(await state()).toBe("1 1");

        await deployToKubernetes(attempt(busybox("old"), owner).attempt, client(), ownNamespace);

        // `replicas: 1` is the default, so the spec, and so the pods, didn't change.
        expect(await state()).toBe("1 1");
        expect(await pods()).toEqual(before);

        // The apply owns `replicas` now, so the next deploy undoes a Stop.
        await setWorkloadsRunning(client(), ownNamespace, parseManifests(busybox("old")), false);
        expect(await state()).toBe("2 0");
        await deployToKubernetes(attempt(busybox("old"), owner).attempt, client(), ownNamespace);
        expect(await state()).toBe("3 1");
    }, 180_000);

    it("redeploys a StatefulSet applied with unlabelled claim templates, and labels its claims", async () => {
        const ownNamespace = environmentNamespace(randomUUID());
        const owner = randomUUID();

        const statefulSets = {
            apiVersion: "apps/v1",
            kind: "StatefulSet",
            plural: "statefulsets",
            namespaced: true,
        };

        const manifest = `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
spec:
  serviceName: db
  selector:
    matchLabels:
      app: db
  template:
    metadata:
      labels:
        app: db
    spec:
      terminationGracePeriodSeconds: 0
      containers:
        - name: main
          image: busybox:1.37
          command: ["sh", "-c", "sleep 3600"]
          volumeMounts: [{ name: data, mountPath: /data }]
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        resources:
          requests:
            storage: 1Mi
`;

        // Applied as before Clowder labelled claim templates; they can't change once applied.
        const [prepared] = prepareObjects(parseManifests(manifest), ownNamespace, owner);

        const old: KubernetesObject = JSON.parse(JSON.stringify(prepared), (key, value) =>
            key === "volumeClaimTemplates" ? YAML.parse(manifest).spec.volumeClaimTemplates : value,
        );

        await ensureNamespace(client(), ownNamespace);
        await applyObject(client(), statefulSets, old);
        expect(
            await waitForRollout(client(), statefulSets, ownNamespace, "db", 120_000),
        ).toMatchObject({ state: "ready" });

        const labels = async (kind: string, path: string) =>
            JSON.parse(
                (await kubectl("-n", ownNamespace, "get", kind, "-o", `jsonpath=${path}`)) || "{}",
            );

        // The controller labels a claim with its template's labels and the selector's: matched by
        // name, since the selector may not be unique to the StatefulSet.
        expect(await labels("pvc/data-db-0", "{.metadata.labels}")).toEqual({ app: "db" });

        expect(
            await deployToKubernetes(attempt(manifest, owner).attempt, client(), ownNamespace),
        ).toEqual(["data-db-0"]);
        expect(await labels("pvc/data-db-0", "{.metadata.labels}")).toEqual({
            app: "db",
            "app.kubernetes.io/managed-by": "clowder",
            "clowder.run/resource": owner,
        });
        expect(
            await labels("statefulset/db", "{.spec.volumeClaimTemplates[0].metadata.labels}"),
        ).toEqual({});

        // Labelled now, the claim isn't taken over again.
        const { attempt: again, logs } = attempt(manifest, owner);

        expect(await deployToKubernetes(again, client(), ownNamespace)).toEqual(["data-db-0"]);
        expect(logs.some((line) => line.includes("now this resource's"))).toBe(false);
    }, 180_000);

    // A crashing init container leaves the main one waiting in PodInitializing, never restarted.
    it.each([
        [
            "pod",
            busybox("crashing").replace("echo hello from clowder; sleep 3600", "exit 1"),
            "restarting",
        ],
        [
            "init container",
            busybox("crashing").replace(
                "      containers:\n",
                '      initContainers:\n        - name: init\n          image: busybox:1.37\n          command: ["sh", "-c", "exit 1"]\n      containers:\n',
            ),
            "created",
        ],
    ])(
        "reports a crash-looping %s as unhealthy, with its reason",
        async (_, manifest, status) => {
            const ownNamespace = environmentNamespace(randomUUID());
            const owner = randomUUID();

            const crashing = manifest.replace(
                "spec:\n  selector",
                // Without a readiness probe, a pod counts as ready for the instant before it exits.
                "spec:\n  minReadySeconds: 5\n  progressDeadlineSeconds: 10\n  selector",
            );

            await expect(
                deployToKubernetes(attempt(crashing, owner).attempt, client(), ownNamespace),
            ).rejects.toThrow("Deployment/crashing didn't roll out");

            const objects = parseManifests(crashing);

            let container:
                | { State: { Status: string; Health: { Status: string }; Error?: string } }
                | undefined;

            // The kubelet backs off after the second crash.
            for (
                let tries = 0;
                tries < 90 && !container?.State.Error?.includes("CrashLoopBackOff");
                tries++
            ) {
                [{ container } = { container: undefined }] =
                    (await runtimeContainers(client(), ownNamespace, [{ id: owner, objects }])).get(
                        owner,
                    ) ?? [];
                await delay(1_000);
            }

            expect(container).toMatchObject({
                State: {
                    Status: status,
                    Health: { Status: "unhealthy" },
                    Error: expect.stringMatching(/^crashing-.*: CrashLoopBackOff/u),
                },
            });
        },
        180_000,
    );
});

describe("removing a resource", () => {
    it("deletes its objects but keeps its volumes and other resources' objects", async () => {
        const client = kubernetesClient(credentials);
        const namespace = environmentNamespace(randomUUID());
        const removed = randomUUID();
        const kept = randomUUID();

        await deployToKubernetes(
            attempt([busybox("web"), service, claim].join("---\n"), removed).attempt,
            client,
            namespace,
        );
        await deployToKubernetes(attempt(busybox("other"), kept).attempt, client, namespace);

        expect(await removeFromKubernetes(client, [{ namespace, resourceId: removed }])).toEqual(
            new Map([[removed, ["data"]]]),
        );

        const remaining = () =>
            kubectl(
                "-n",
                namespace,
                "get",
                "deployments,services",
                "-l",
                `clowder.run/resource=${removed}`,
                "-o",
                "name",
            );

        // Deletion runs in the foreground, so the Deployment goes once its pods have stopped.
        for (let tries = 0; (await remaining()) && tries < 60; tries++) await delay(1_000);

        expect(await remaining()).toBe("");
        expect(await kubectl("-n", namespace, "get", "pvc", "-o", "name")).toBe(
            "persistentvolumeclaim/data",
        );
        expect(await kubectl("-n", namespace, "get", "deployments", "-o", "name")).toBe(
            "deployment.apps/other",
        );
    }, 240_000);
});

describe("Kubernetes clusters in the API", () => {
    const databaseName = `clowder_kubernetes_api_test_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;

    beforeAll(async () => {
        process.env.APP_SECRET = "a-secure-test-encryption-key-32-characters";
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const organizationId = await insertUserWithOrganization(
            db,
            "kube",
            "Kube",
            "kube@example.test",
        );

        // Live log streams re-check this session while they're open.
        await db.$client.query(
            `INSERT INTO session (id, token, user_id, active_organization_id, expires_at, updated_at)
            VALUES ('kube-session', 'kube-token', 'kube', $1, now() + interval '1 hour', now())`,
            [organizationId],
        );

        // SAFETY: router authorization reads only the identity, session and active organization.
        context = {
            db,
            session: {
                user: { id: "kube" },
                session: {
                    id: "kube-session",
                    token: "kube-token",
                    activeOrganizationId: organizationId,
                },
            },
        } as Context;
    });

    afterAll(async () => {
        await db?.$client.end();
        await admin?.$client.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        await admin?.$client.end();
    });

    it("adds a cluster only with a token that works, and keeps the token encrypted", async () => {
        const input = {
            name: "k3s",
            server: credentials.server,
            token: credentials.token,
            certificate: credentials.certificate ?? undefined,
        };

        await expect(
            call(clusterRouter.createKubernetesCluster, { ...input, token: "wrong" }, { context }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const cluster = await call(clusterRouter.createKubernetesCluster, input, { context });

        expect(cluster).toMatchObject({
            kind: "kubernetes",
            distribution: "k3s",
            capabilities: {
                exec: true,
                volumes: true,
                gateways: false,
                ingress: false,
                observability: false,
                workloads: true,
            },
        });

        // Clusters added before capabilities were checked fill them in on their next health check.
        await db.$client.query(
            "UPDATE kubernetes_clusters SET capabilities = NULL WHERE cluster_id = $1",
            [cluster.id],
        );

        const overview = await call(
            clusterRouter.getCluster,
            { clusterId: cluster.id },
            { context },
        );

        expect(overview.kubernetes?.capabilities).toEqual(cluster.capabilities);

        const { rows } = await db.$client.query<{ token: string }>(
            "SELECT token FROM kubernetes_clusters WHERE cluster_id = $1",
            [cluster.id],
        );

        expect(rows[0]?.token.startsWith("enc:v1:")).toBe(true);
        expect(await kubernetesCredentials(db, cluster.id)).toEqual({
            ...credentials,
            certificate: credentials.certificate?.trim(),
            namespaces: null,
        });

        const { items } = await call(clusterRouter.listClusters, undefined, { context });

        expect(items).toEqual([
            expect.objectContaining({
                id: cluster.id,
                kind: "kubernetes",
                capabilities: cluster.capabilities,
                diagnostics: null,
            }),
        ]);

        // Uncloud-only procedures say why instead of calling a sidecar that isn't there.
        await expect(
            call(clusterRouter.getDomain, { clusterId: cluster.id }, { context }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

        const project = await call(
            projectsRouter.createProject,
            { name: "apps", clusterId: cluster.id },
            { context },
        );

        await expect(
            call(
                resourcesRouter.createResource,
                { projectId: project.id!, name: "compose", compose: "services: {}\n" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await expect(
            call(
                resourcesRouter.createResource,
                { projectId: project.id!, name: "bad", type: "manifests", manifests: "kind: [" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const manifests = [busybox("web"), service].join("---\n");
        const projectId = project.id!;

        const resource = await call(
            resourcesRouter.createResource,
            { projectId, name: "web", type: "manifests", manifests },
            { context },
        );

        expect(resource).toMatchObject({ type: "manifests", draftSpec: manifests });

        // The canvas can't draw manifests yet, but a project holding them still loads.
        await call(resourcesRouter.getProjectGraph, { projectId }, { context });

        const { id } = await call(
            resourcesRouter.deploy,
            { projectId, resourceId: resource!.id },
            { context },
        );

        await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});

        const { rows: deployed } = await db.$client.query<{ status: string }>(
            "SELECT status FROM deployments WHERE id = $1",
            [id],
        );

        expect(deployed[0]?.status).toBe("ready");
        expect(
            await kubectl(
                "-n",
                environmentNamespace(projectId),
                "get",
                "deployments",
                "-o",
                "name",
            ),
        ).toBe("deployment.apps/web");

        // Deployed manifests become the resource's spec, which the canvas reads too.
        await call(resourcesRouter.getProjectGraph, { projectId }, { context });

        // Live logs come from pods/log, with the workload as the service, selectable by its ID.
        const scope = { projectId, resourceId: resource!.id };
        const { services } = await call(resourcesRouter.listLogServices, scope, { context });

        expect(services).toEqual([expect.objectContaining({ name: "web" })]);

        const serviceIds = services.map((service) => service.id);

        const events = await call(
            resourcesRouter.streamLogs,
            { ...scope, serviceIds },
            { context },
        );

        const lines: { message: string; serviceId: string }[] = [];

        for await (const event of events) {
            if (event.type === "logs") lines.push(...event.logs);

            if (lines.some((log) => log.message === "hello from clowder")) break;
        }

        expect(lines).toContainEqual(
            expect.objectContaining({ message: "hello from clowder", serviceId: serviceIds[0] }),
        );

        // An expired session can't open a stream that reads with the cluster's token.
        await db.$client.query(
            "UPDATE session SET expires_at = now() - interval '1 second' WHERE id = 'kube-session'",
        );
        await expect(
            (await call(resourcesRouter.streamLogs, scope, { context })).next(),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await db.$client.query(
            "UPDATE session SET expires_at = now() + interval '1 hour' WHERE id = 'kube-session'",
        );

        // Deleting the deploy's history doesn't leave its workloads behind when the resource goes.
        await db.$client.query("DELETE FROM deployments WHERE resource_id = $1", [resource!.id]);
        await call(
            resourcesRouter.deleteResource,
            { projectId, resourceIds: [resource!.id] },
            { context },
        );

        expect(
            await kubectl("-n", environmentNamespace(projectId), "get", "services", "-o", "name"),
        ).toBe("");
    }, 180_000);

    it("deploys into the user's own namespace without touching what's already there", async () => {
        const [cluster] = await db.select().from(kubernetesClusters);
        await kubectl("create", "namespace", "team-a");
        await kubectl("label", "namespace", "team-a", "app.kubernetes.io/managed-by=Helm");
        await kubectl("-n", "team-a", "create", "configmap", "theirs");

        const project = await call(
            projectsRouter.createProject,
            { name: "own", clusterId: cluster!.clusterId, namespace: "team-a" },
            { context },
        );

        const resource = await call(
            resourcesRouter.createResource,
            {
                projectId: project.id,
                name: "web",
                type: "manifests",
                manifests: [busybox("web"), service].join("---\n"),
            },
            { context },
        );

        const scope = {
            clusterId: cluster!.clusterId,
            projectId: project.id,
            resourceId: resource!.id,
        };

        const { id } = await call(resourcesRouter.deploy, scope, { context });

        await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});

        expect(await kubectl("-n", "team-a", "get", "deployments", "-o", "name")).toBe(
            "deployment.apps/web",
        );
        expect(await call(resourcesRouter.getContainers, scope, { context })).not.toEqual([]);

        const graph = await call(
            resourcesRouter.getProjectGraph,
            { projectId: project.id },
            { context },
        );

        expect(JSON.stringify(graph)).toContain("web.team-a.svc.cluster.local");

        await call(
            resourcesRouter.deleteResource,
            { projectId: project.id, resourceIds: [resource!.id] },
            { context },
        );

        expect(await kubectl("-n", "team-a", "get", "services", "-o", "name")).toBe("");
        expect(await kubectl("-n", "team-a", "get", "configmap", "theirs", "-o", "name")).toBe(
            "configmap/theirs",
        );
        expect(
            await kubectl(
                "get",
                "namespace",
                "team-a",
                "-o",
                "jsonpath={.metadata.labels.app\\.kubernetes\\.io/managed-by}",
            ),
        ).toBe("Helm");
    }, 180_000);

    it("hands referenced values to pods through a Secret, never the workload", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const project = await call(
            projectsRouter.createProject,
            { name: "refs", clusterId: cluster!.id },
            { context },
        );

        const projectId = project.id!;
        const namespace = environmentNamespace(projectId);

        const create = async (name: string, manifests: string) =>
            (await call(
                resourcesRouter.createResource,
                { projectId, name, type: "manifests", manifests },
                { context },
            ))!.id;

        const deploy = async (resourceId: string) => {
            const { id } = await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context },
            );

            await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});

            const { rows } = await db.$client.query<{ status: string }>(
                "SELECT status FROM deployments WHERE id = $1",
                [id],
            );

            expect(rows[0]?.status).toBe("ready");
        };

        const database = (password: string) =>
            [withEnv(busybox("web"), { PASSWORD: password }), service].join("---\n");

        const dbId = await create("db", database("s3cret"));

        await deploy(dbId);

        const appId = await create(
            "app",
            withEnv(busybox("app"), {
                DB_PASS: `{{ ${dbId}.PASSWORD }}`,
                DB_URL: `http://{{ ${dbId}.WEB_INTERNAL_HOST }}:80`,
                DB_USER: "app",
                // Kubernetes expands the container's own $(NAME) next to a reference.
                DB_DSN: `postgres://$(DB_USER):{{ ${dbId}.PASSWORD }}@db`,
            }),
        );

        await deploy(appId);

        // A pod still shutting down after a rollout may refuse exec.
        const env = (key: string) =>
            kubectl("-n", namespace, "exec", "deploy/app", "--", "printenv", key).catch(() => "");

        expect(await env("DB_PASS")).toBe("s3cret");
        expect(await env("DB_URL")).toBe(`http://web.${namespace}.svc.cluster.local:80`);
        expect(await env("DB_DSN")).toBe("postgres://app:s3cret@db");

        const workload = await kubectl("-n", namespace, "get", "deployment", "app", "-o", "json");

        expect(workload).not.toContain("s3cret");
        expect(workload).toContain(`clowder-refs-${appId}`);

        // The app's manifests are unchanged, but its next deploy restarts pods with the new value.
        await db.$client.query("UPDATE resources SET draft_spec = $2 WHERE id = $1", [
            dbId,
            database("rotated"),
        ]);
        await deploy(dbId);
        await deploy(appId);

        for (let tries = 0; (await env("DB_PASS")) !== "rotated" && tries < 30; tries++)
            await delay(1_000);

        expect(await env("DB_PASS")).toBe("rotated");

        // A broken reference fails before anything is queued.
        await db.$client.query("UPDATE resources SET draft_spec = $2 WHERE id = $1", [
            appId,
            withEnv(busybox("app"), { X: `{{ ${dbId}.NOPE }}` }),
        ]);
        await expect(
            call(resourcesRouter.deploy, { projectId, resourceId: appId }, { context }),
        ).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: 'Resource "db" has no variable NOPE.',
        });

        // Without references, the next deploy prunes the Secret.
        await db.$client.query("UPDATE resources SET draft_spec = $2 WHERE id = $1", [
            appId,
            busybox("app"),
        ]);
        await deploy(appId);

        expect(
            await kubectl(
                "-n",
                namespace,
                "get",
                "secret",
                `clowder-refs-${appId}`,
                "--ignore-not-found",
                "-o",
                "name",
            ),
        ).toBe("");
    }, 300_000);

    it("deploys the PostgreSQL template, which another resource reaches through references", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const project = await call(
            projectsRouter.createProject,
            { name: "data", clusterId: cluster!.id },
            { context },
        );

        const projectId = project.id!;

        const deploy = async (resourceId: string) => {
            const { id } = await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context },
            );

            // Pulling postgres:18-alpine can take a while on a cold node.
            await deployResource(db, id, AbortSignal.timeout(240_000), async () => {});

            const { rows } = await db.$client.query<{ status: string; error: string | null }>(
                "SELECT status, error FROM deployments WHERE id = $1",
                [id],
            );

            expect(rows[0]).toMatchObject({ status: "ready" });
        };

        const database = await call(
            resourcesRouter.createResource,
            { projectId, name: "PostgreSQL", template: { appId: "postgresql", version: "18" } },
            { context },
        );

        expect(database).toMatchObject({ type: "manifests", settings: { engine: "postgresql" } });

        // Ready only once pg_isready answers.
        await deploy(database!.id);

        const reference = (key: string) => `{{ ${database!.id}.${key} }}`;

        // Its readiness probe runs a query, so the rollout only finishes once it got in.
        const client = await call(
            resourcesRouter.createResource,
            {
                projectId,
                name: "client",
                type: "manifests",
                manifests: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: client
spec:
  selector:
    matchLabels:
      app: client
  template:
    metadata:
      labels:
        app: client
    spec:
      terminationGracePeriodSeconds: 0
      containers:
        - name: main
          image: postgres:18-alpine
          command: ["sleep", "3600"]
          env:
            - name: PGHOST
              value: "${reference("POSTGRES_INTERNAL_HOST")}"
            - name: PGUSER
              value: "${reference("POSTGRES_USER")}"
            - name: PGPASSWORD
              value: "${reference("POSTGRES_PASSWORD")}"
            - name: PGDATABASE
              value: "${reference("POSTGRES_DB")}"
          readinessProbe:
            exec:
              command: ["psql", "-c", "select 1"]
            periodSeconds: 2
`,
            },
            { context },
        );

        await deploy(client!.id);

        expect(
            await kubectl(
                "-n",
                environmentNamespace(projectId),
                "get",
                "pvc",
                "-o",
                "jsonpath={.items[*].metadata.name}",
            ),
        ).toBe("data-postgres-0");

        // Its claim template's label is how a deleted database's data is found and kept.
        expect(
            await kubectl(
                "-n",
                environmentNamespace(projectId),
                "get",
                "pvc",
                "data-postgres-0",
                "-o",
                "jsonpath={.metadata.labels.clowder\\.run/resource}",
            ),
        ).toBe(database!.id);

        const input = { clusterId: cluster!.id, projectId, resourceId: database!.id };
        const namespace = environmentNamespace(projectId);

        const query = (sql: string) =>
            call(resourcesRouter.queryPostgres, { ...input, query: sql }, { context });

        // The Tables tab's queries run psql in the database's pod.
        expect(
            await query(
                "CREATE TABLE notes (id int, body text); INSERT INTO notes VALUES (1, 'hi'); SELECT * FROM notes",
            ),
        ).toEqual({ columns: ["id", "body"], rows: [["1", "hi"]], command: "SELECT 1" });
        expect(
            (
                await query(
                    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
                )
            ).rows,
        ).toEqual([["notes"]]);

        // A terminal round trip through the API, in the database's own pod.
        const events = await call(
            terminalRouter.open,
            { projectId, resourceId: database!.id, cols: 100, rows: 30 },
            { context },
        );

        const next = async () => {
            const { value, done } = await events.next();

            return done ? undefined : value;
        };

        const opened = await next();

        expect(opened).toMatchObject({ type: "open" });

        const id = opened?.type === "open" ? opened.id : "";

        await call(terminalRouter.send, { id, data: "echo $((6 * 7))\n" }, { context });

        let output = "";

        while (!output.includes("42")) {
            const event = await next();

            if (event?.type !== "output") break;
            output += event.data;
        }

        expect(output).toContain("42");
        await events.return?.(undefined);

        // Credentials come from the StatefulSet's env, the host from its Service.
        const connection = await call(resourcesRouter.getConnection, input, { context });

        expect(connection).toMatchObject({
            internal: expect.stringMatching(
                new RegExp(
                    `^postgresql://postgres:[^@]+@postgres\\.${namespace}\\.svc\\.cluster\\.local:5432/app$`,
                ),
            ),
            enabled: false,
            // Traefik is off, so no LoadBalancer has an address on this cluster.
            nodePort: true,
        });

        const {
            rows: [draft],
        } = await db.$client.query<{ draft_spec: string }>(
            "SELECT draft_spec FROM resources WHERE id = $1",
            [database!.id],
        );

        const edit = { ...input, expectedSpec: draft!.draft_spec, expectedSource: null };

        // A NodePort opens the database on every node, so it needs the user's say-so.
        await expect(
            call(resourcesRouter.enableExternalConnection, edit, { context }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

        const enabled = await call(
            resourcesRouter.enableExternalConnection,
            { ...edit, nodePort: true },
            { context },
        );

        expect(enabled.draftSpec).toContain("name: postgres-external");
        expect(await call(resourcesRouter.getConnection, input, { context })).toMatchObject({
            enabled: true,
            pendingDeployment: true,
            external: null,
        });

        await deploy(database!.id);

        const external = await call(resourcesRouter.getConnection, input, { context });

        expect(external).toMatchObject({ enabled: true, pendingDeployment: false, nodePort: true });

        const address = new URL(external!.external!);

        expect(Number(address.port)).toBeGreaterThanOrEqual(30_000);

        // The node's port answers from outside the cluster, once kube-proxy has caught up.
        const answers = () =>
            new Promise<boolean>((done) => {
                const socket = connect(Number(address.port), address.hostname, () => {
                    socket.end();
                    done(true);
                }).once("error", () => done(false));
            });

        for (let tries = 0; !(await answers()) && tries < 30; tries++) await delay(500);

        expect(await answers()).toBe(true);

        // Without the exec capability, Tables and Terminal refuse.
        await db.$client.query(
            `UPDATE kubernetes_clusters SET capabilities = jsonb_set(capabilities, '{exec}', 'false')
            WHERE cluster_id = $1`,
            [cluster!.id],
        );
        await expect(query("SELECT 1")).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

        const refused = call(
            terminalRouter.open,
            { projectId, resourceId: database!.id, cols: 100, rows: 30 },
            { context },
        );

        await expect(refused).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        await db.$client.query(
            `UPDATE kubernetes_clusters SET capabilities = jsonb_set(capabilities, '{exec}', 'true')
            WHERE cluster_id = $1`,
            [cluster!.id],
        );
    }, 600_000);

    it("keeps claims as volume cards, and only deleting a card deletes one", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const project = await call(
            projectsRouter.createProject,
            { name: "volumes", clusterId: cluster!.id },
            { context },
        );

        const projectId = project.id!;
        const namespace = environmentNamespace(projectId);

        // A Deployment `name` mounting the claim `data` at /data.
        const mounting = (name: string) =>
            `${busybox(name)}          volumeMounts: [{ name: data, mountPath: /data }]
      volumes: [{ name: data, persistentVolumeClaim: { claimName: data } }]
`;

        const files = (size: string) => [mounting("web"), claim.replace("1Mi", size)].join("---\n");

        const deploy = async (resourceId: string, spec?: string) => {
            if (spec)
                await db.$client.query("UPDATE resources SET draft_spec = $2 WHERE id = $1", [
                    resourceId,
                    spec,
                ]);

            const { id } = await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context },
            );

            // A failed attempt throws once it has recorded why; the job's failure hook ends it.
            await deployResource(db, id, AbortSignal.timeout(150_000), async () => {}).catch(() =>
                db.$client.query(
                    "UPDATE deployments SET status = 'failed', finished_at = now() WHERE id = $1",
                    [id],
                ),
            );

            const { rows } = await db.$client.query<{ status: string; error: string | null }>(
                "SELECT status, error FROM deployments WHERE id = $1",
                [id],
            );

            return rows[0];
        };

        const cards = async () =>
            (
                await db.$client.query<{ id: string; name: string; volume: string }>(
                    `SELECT r.id, r.name, v.name AS volume FROM volumes v
                     JOIN resources r ON r.id = v.resource_id
                     WHERE r.project_id = $1 AND r.type = 'volume'`,
                    [projectId],
                )
            ).rows;

        const claims = () => kubectl("-n", namespace, "get", "pvc", "-o", "name");

        const until = async (done: () => Promise<boolean>) => {
            for (let tries = 0; !(await done()) && tries < 90; tries++) await delay(1_000);
        };

        const resource = await call(
            resourcesRouter.createResource,
            { projectId, name: "files", type: "manifests", manifests: files("1Mi") },
            { context },
        );

        expect(await deploy(resource!.id)).toMatchObject({ status: "ready" });

        // local-path can't grow a bound claim; the API server's reason reaches the deployment.
        expect((await deploy(resource!.id, files("2Mi")))?.error).toContain("must support resize");

        // Dropped from the manifests, the claim stays and becomes a card.
        expect(await deploy(resource!.id, busybox("web"))).toMatchObject({ status: "ready" });
        expect(await claims()).toBe("persistentvolumeclaim/data");
        expect(await cards()).toEqual([
            expect.objectContaining({ name: "data", volume: `${namespace}/data` }),
        ]);

        // Drawn by its claim's name, since volume names are part of canvas node ids.
        const [kept] = await cards();
        const graph = await call(resourcesRouter.getProjectGraph, { projectId }, { context });

        expect(graph.resources.find((entry) => entry.id === kept!.id)?.volumes).toEqual([
            { name: "data", services: [], mounts: [] },
        ]);

        // Defined again, the claim is the resource's once more and its card goes.
        expect(await deploy(resource!.id, files("1Mi"))).toMatchObject({ status: "ready" });
        expect(await cards()).toEqual([]);

        // A deploy that drops the claim and then fails to roll out still keeps it as a card.
        const broken = busybox("web")
            .replace("busybox:1.37", "clowder.invalid/missing:1")
            .replace("spec:\n  selector", "spec:\n  progressDeadlineSeconds: 10\n  selector");

        expect(await deploy(resource!.id, broken)).toMatchObject({ status: "failed" });
        expect(await cards()).toEqual([
            expect.objectContaining({ name: "data", volume: `${namespace}/data` }),
        ]);
        expect(await deploy(resource!.id, files("1Mi"))).toMatchObject({ status: "ready" });
        expect(await cards()).toEqual([]);

        await call(
            resourcesRouter.deleteResource,
            { projectId, resourceIds: [resource!.id] },
            { context },
        );

        const [card] = await cards();

        expect(card).toMatchObject({ name: "data" });
        expect(await claims()).toBe("persistentvolumeclaim/data");

        // Another resource mounting the kept claim keeps it from being deleted.
        const reader = await call(
            resourcesRouter.createResource,
            { projectId, name: "reader", type: "manifests", manifests: mounting("reader") },
            { context },
        );

        expect(await deploy(reader!.id)).toMatchObject({ status: "ready" });
        await expect(
            call(volumesRouter.remove, { projectId, resourceId: card!.id }, { context }),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        await call(
            resourcesRouter.deleteResource,
            { projectId, resourceIds: [reader!.id] },
            { context },
        );
        await until(async () => !(await kubectl("-n", namespace, "get", "pods", "-o", "name")));

        await call(volumesRouter.remove, { projectId, resourceId: card!.id }, { context });
        await until(async () => !(await claims()));

        expect(await claims()).toBe("");
        expect(await cards()).toEqual([]);
    }, 600_000);

    it("deletes a project with the claims its live workloads still mount", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const project = await call(
            projectsRouter.createProject,
            { name: "doomed", clusterId: cluster!.id },
            { context },
        );

        const projectId = project.id!;
        const namespace = environmentNamespace(projectId);

        const manifests = [
            `${busybox("web")}          volumeMounts: [{ name: data, mountPath: /data }]
      volumes: [{ name: data, persistentVolumeClaim: { claimName: data } }]
`,
            claim,
        ].join("---\n");

        const resource = await call(
            resourcesRouter.createResource,
            { projectId, name: "files", type: "manifests", manifests },
            { context },
        );

        const { id } = await call(
            resourcesRouter.deploy,
            { projectId, resourceId: resource!.id },
            { context },
        );

        await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});

        // A pod the garbage collector hasn't reached yet: it mounts `data` and starts terminating
        // only a few seconds into the delete.
        const holder = {
            spec: {
                terminationGracePeriodSeconds: 0,
                containers: [
                    {
                        name: "holder",
                        image: "busybox:1.37",
                        command: ["sleep", "3600"],
                        volumeMounts: [{ name: "data", mountPath: "/data" }],
                    },
                ],
                volumes: [{ name: "data", persistentVolumeClaim: { claimName: "data" } }],
            },
        };

        await kubectl(
            "-n",
            namespace,
            "run",
            "holder",
            "--image=busybox:1.37",
            "--restart=Never",
            `--overrides=${JSON.stringify(holder)}`,
        );

        const released = delay(3_000).then(() =>
            kubectl("-n", namespace, "delete", "pod", "holder", "--wait=false"),
        );

        await call(projectsRouter.deleteProject, { projectId, deleteVolumes: true }, { context });
        await released;

        for (let tries = 0; tries < 90; tries++) {
            if (!(await kubectl("-n", namespace, "get", "pvc", "-o", "name"))) break;

            await delay(1_000);
        }

        expect(await kubectl("-n", namespace, "get", "pvc", "-o", "name")).toBe("");
        expect(
            (await db.$client.query("SELECT 1 FROM projects WHERE id = $1", [projectId])).rows,
        ).toEqual([]);
    }, 300_000);

    it("hands a deleted resource's claims to the StatefulSet that uses them again", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const project = await call(
            projectsRouter.createProject,
            { name: "reuse", clusterId: cluster!.id },
            { context },
        );

        const projectId = project.id!;
        const namespace = environmentNamespace(projectId);

        const manifests = `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
spec:
  serviceName: db
  selector:
    matchLabels:
      app: db
  template:
    metadata:
      labels:
        app: db
    spec:
      terminationGracePeriodSeconds: 0
      containers:
        - name: main
          image: busybox:1.37
          command: ["sh", "-c", "sleep 3600"]
          volumeMounts: [{ name: data, mountPath: /data }]
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: [ReadWriteOnce]
        resources:
          requests:
            storage: 1Mi
`;

        const create = async (name: string) =>
            (await call(
                resourcesRouter.createResource,
                { projectId, name, type: "manifests", manifests },
                { context },
            ))!.id;

        const deploy = async (resourceId: string) => {
            const { id } = await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context },
            );

            await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});
        };

        const cards = async () =>
            (
                await db.$client.query<{ id: string; name: string }>(
                    "SELECT id, name FROM resources WHERE project_id = $1 AND type = 'volume'",
                    [projectId],
                )
            ).rows;

        const owner = () =>
            kubectl(
                "-n",
                namespace,
                "get",
                "pvc",
                "data-db-0",
                "-o",
                "jsonpath={.metadata.labels.clowder\\.run/resource}",
            );

        const first = await create("first");

        await deploy(first);
        await call(
            resourcesRouter.deleteResource,
            { projectId, resourceIds: [first] },
            { context },
        );

        const [card] = await cards();

        expect(card).toMatchObject({ name: "data-db-0" });
        expect(await owner()).toBe(first);

        // Deleted in the background: the replacement's StatefulSet takes its name once it's gone.
        for (let tries = 0; tries < 90; tries++) {
            if (!(await kubectl("-n", namespace, "get", "statefulsets,pods", "-o", "name"))) break;

            await delay(1_000);
        }

        // Manifests naming the claim keep its card from being deleted, though no pod mounts it.
        const second = await create("second");

        await expect(
            call(volumesRouter.remove, { projectId, resourceId: card!.id }, { context }),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        // Its StatefulSet mounts the claim again, so the claim is its own and the card goes.
        await deploy(second);
        expect(await owner()).toBe(second);
        expect(await cards()).toEqual([]);
    }, 300_000);

    it("stops, starts and redeploys a resource's workloads in place", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const clusterId = cluster!.id;

        const project = await call(
            projectsRouter.createProject,
            { name: "runtime", clusterId },
            { context },
        );

        const projectId = project.id!;
        const namespace = environmentNamespace(projectId);

        const manifests = busybox("web").replace(
            "spec:\n  selector",
            "spec:\n  replicas: 2\n  selector",
        );

        const resource = await call(
            resourcesRouter.createResource,
            { projectId, name: "web", type: "manifests", manifests },
            { context },
        );

        const resourceId = resource!.id;

        const deploy = async (recreate = false) => {
            const { id } = await call(
                resourcesRouter.deploy,
                { projectId, resourceId, recreate },
                { context },
            );

            await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});
        };

        const containerSchema = v.object({
            Id: v.string(),
            State: v.object({ Status: v.string() }),
        });

        // What the card reads: `[Id, status]` of each container.
        const containers = async () =>
            (
                (
                    await call(
                        resourcesRouter.getProjectContainers,
                        { clusterId, projectId },
                        { context },
                    )
                )[resourceId] ?? []
            ).map((item) => {
                const { Id, State } = v.parse(containerSchema, item.container);

                return [Id, State.Status];
            });

        const running = async () =>
            (await containers()).flatMap(([id, status]) => (status === "running" ? [id] : []));

        const replicas = () =>
            kubectl("-n", namespace, "get", "deployment", "web", "-o", "jsonpath={.spec.replicas}");

        const setRunning = (value: boolean) =>
            call(
                resourcesRouter.setRunning,
                { clusterId, projectId, resourceId, running: value },
                { context },
            );

        const until = async (done: () => Promise<boolean>) => {
            for (let tries = 0; !(await done()) && tries < 90; tries++) await delay(1_000);
        };

        await deploy();
        await until(async () => (await running()).length === 2);
        expect(await running()).toHaveLength(2);

        // Stopped: no replicas, and the card reads one exited container for the workload.
        await setRunning(false);
        expect(await replicas()).toBe("0");
        expect(await containers()).toEqual([["Deployment/web", "exited"]]);

        // Started: the deployed spec's replicas.
        await setRunning(true);
        expect(await replicas()).toBe("2");

        // A deploy starts a stopped resource again, as on Uncloud.
        await setRunning(false);
        await deploy();
        expect(await replicas()).toBe("2");
        await until(async () => (await running()).length === 2);

        const restartedAt = () =>
            kubectl(
                "-n",
                namespace,
                "get",
                "deployment",
                "web",
                "-o",
                "jsonpath={.spec.template.metadata.annotations.kubectl\\.kubernetes\\.io/restartedAt}",
            );

        // Redeploy replaces every pod even though nothing changed.
        const before = await running();

        await deploy(true);
        await until(async () => (await running()).length === 2);

        const after = await running();

        expect(after).toHaveLength(2);
        expect(after.filter((id) => before.includes(id))).toEqual([]);
        expect(await restartedAt()).not.toBe("");

        // The next plain deploy keeps the stamp, so it rolls nothing out.
        const stamp = await restartedAt();

        await deploy();
        expect(await restartedAt()).toBe(stamp);
        expect(await running()).toEqual(after);
    }, 600_000);

    it("keeps a resource's logs and charts its pods once monitoring is installed", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const clusterId = cluster!.id;

        // Nothing to read from until the components run.
        const project = await call(
            projectsRouter.createProject,
            { name: "observed", clusterId },
            { context },
        );

        const projectId = project.id!;

        await expect(
            call(clusterRouter.getObservabilityServices, { clusterId }, { context }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

        const components = await call(
            clusterRouter.getMonitoringComponents,
            { clusterId },
            { context },
        );

        // Rendered once: opening the dialog again shows the same password.
        expect(await call(clusterRouter.getMonitoringComponents, { clusterId }, { context })).toBe(
            components,
        );
        expect(components).toContain(`value: "${clusterId}"`);
        expect(components).not.toContain("${GREPTIME_PASSWORD}");

        await k3s.copyContentToContainer([{ content: components, target: "/tmp/components.yaml" }]);
        await kubectl("apply", "-f", "/tmp/components.yaml");

        for (const workload of [
            "statefulset/greptime",
            "deployment/kube-state-metrics",
            "daemonset/alloy",
        ])
            await kubectl("-n", "clowder-system", "rollout", "status", workload, "--timeout=300s");

        // The cluster's page checks again, which turns the feature on.
        const overview = await call(clusterRouter.getCluster, { clusterId }, { context });

        expect(overview.kubernetes?.capabilities.observability).toBe(true);

        const resource = await call(
            resourcesRouter.createResource,
            { projectId, name: "web", type: "manifests", manifests: busybox("web") },
            { context },
        );

        const resourceId = resource!.id;
        const { id } = await call(resourcesRouter.deploy, { projectId, resourceId }, { context });

        await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});

        const scope = { projectId, resourceId };

        const { services, historyAvailable } = await call(resourcesRouter.listLogServices, scope, {
            context,
        });

        expect(historyAvailable).toBe(true);

        // The live stream's answer replaces the list's in the browser.
        const watched = await call(resourcesRouter.streamLogs, scope, { context });
        const { value: opening } = await watched.next();

        expect(opening).toMatchObject({ type: "services", historyAvailable: true });
        await watched.return(undefined);

        const now = Date.now();

        const search = {
            ...scope,
            serviceIds: services.map((service) => service.id),
            start: new Date(now - 600_000).toISOString(),
            end: new Date(now + 600_000).toISOString(),
            query: "hello from",
        };

        // Alloy ships lines within seconds; the API server proxies the query to GreptimeDB.
        await vi.waitFor(
            async () => {
                const { logs } = await call(resourcesRouter.searchLogs, search, { context });

                expect(logs).toEqual([
                    expect.objectContaining({
                        message: "hello from clowder",
                        serviceId: "web",
                        serviceName: "web",
                        container: "main",
                        stream: "stdout",
                    }),
                ]);
            },
            { timeout: 120_000, interval: 3_000 },
        );

        const observed = await call(
            clusterRouter.getObservabilityServices,
            { clusterId },
            { context },
        );

        expect(observed).toContainEqual(
            expect.objectContaining({
                id: resourceId,
                resource: { projectId, resourceId, name: "web" },
                containers: [expect.objectContaining({ name: expect.stringMatching(/^web-/u) })],
            }),
        );

        // A rate needs two scrapes, 30s apart.
        await vi.waitFor(
            async () => {
                const { series } = await call(
                    clusterRouter.getObservabilityMetric,
                    { clusterId, name: "serviceCpu", range: "1h", serviceIds: [resourceId] },
                    { context },
                );

                expect(series).toContainEqual(
                    expect.objectContaining({
                        serviceId: resourceId,
                        container: expect.stringMatching(/^web-/u),
                        values: expect.arrayContaining([expect.any(Number)]),
                    }),
                );
            },
            { timeout: 180_000, interval: 5_000 },
        );

        // Log services are workloads, not pods: stopped, `web` still finds the lines it kept.
        expect(search.serviceIds).toEqual(["web"]);
        await call(
            resourcesRouter.setRunning,
            { clusterId, projectId, resourceId, running: false },
            { context },
        );
        await vi.waitFor(
            async () =>
                expect(
                    await kubectl(
                        "-n",
                        environmentNamespace(projectId),
                        "get",
                        "pods",
                        "-o",
                        "name",
                    ),
                ).toBe(""),
            { timeout: 60_000, interval: 1_000 },
        );
        expect((await call(resourcesRouter.listLogServices, scope, { context })).services).toEqual([
            { id: "web", name: "web" },
        ]);
        expect((await call(resourcesRouter.searchLogs, search, { context })).logs).toHaveLength(1);

        // Live logs opened while nothing runs follow the pod that starts later.
        const live = await call(
            resourcesRouter.streamLogs,
            { ...scope, serviceNames: ["web"] },
            { context },
        );

        await live.next();
        await call(
            resourcesRouter.setRunning,
            { clusterId, projectId, resourceId, running: true },
            { context },
        );

        for await (const event of live)
            if (
                event.type === "logs" &&
                event.logs.some((log) => log.message === "hello from clowder")
            )
                break;
    }, 900_000);

    // Last in the file: earlier tests expect a cluster without the Gateway API. No controller
    // runs, so the test sets Gateway and HTTPRoute status by hand, as a controller would.
    it("lists the Gateways a project can use and warns about a route a Gateway can't resolve", async () => {
        const crd = (plural: string, kind: string) => ({
            apiVersion: "apiextensions.k8s.io/v1",
            kind: "CustomResourceDefinition",
            metadata: {
                name: `${plural}.gateway.networking.k8s.io`,
                // The API server only accepts CRDs in a *.k8s.io group with this annotation.
                annotations: {
                    "api-approved.kubernetes.io":
                        "https://github.com/kubernetes-sigs/gateway-api/pull/1538",
                },
            },
            spec: {
                group: "gateway.networking.k8s.io",
                scope: "Namespaced",
                names: { plural, singular: kind.toLowerCase(), kind, listKind: `${kind}List` },
                versions: [
                    {
                        name: "v1",
                        served: true,
                        storage: true,
                        subresources: { status: {} },
                        schema: {
                            openAPIV3Schema: {
                                type: "object",
                                "x-kubernetes-preserve-unknown-fields": true,
                            },
                        },
                    },
                ],
            },
        });

        const gateway = (name: string, allowedRoutes: { namespaces?: { from: string } }) => ({
            apiVersion: "gateway.networking.k8s.io/v1",
            kind: "Gateway",
            metadata: { name, namespace: "gateways" },
            spec: {
                gatewayClassName: "test",
                listeners: [{ name: "http", protocol: "HTTP", port: 80, allowedRoutes }],
            },
        });

        await k3s.copyContentToContainer([
            {
                content: [crd("gateways", "Gateway"), crd("httproutes", "HTTPRoute")]
                    .map((object) => YAML.stringify(object))
                    .join("---\n"),
                target: "/tmp/gateway-api.yaml",
            },
        ]);
        await kubectl("apply", "-f", "/tmp/gateway-api.yaml");
        await kubectl(
            "wait",
            "--for=condition=Established",
            "crd/gateways.gateway.networking.k8s.io",
            "crd/httproutes.gateway.networking.k8s.io",
        );
        await kubectl("create", "namespace", "gateways");
        await k3s.copyContentToContainer([
            {
                content: [
                    gateway("public", { namespaces: { from: "All" } }),
                    gateway("private", {}),
                ]
                    .map((object) => YAML.stringify(object))
                    .join("---\n"),
                target: "/tmp/gateways.yaml",
            },
        ]);
        await kubectl("apply", "-f", "/tmp/gateways.yaml");
        await kubectl(
            "-n",
            "gateways",
            "patch",
            "gateway",
            "public",
            "--subresource=status",
            "--type=merge",
            "-p",
            JSON.stringify({
                status: { addresses: [{ type: "IPAddress", value: "203.0.113.10" }] },
            }),
        );

        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const clusterId = cluster!.id;

        // The page's health check stores the capability the Gateway API turned on.
        const overview = await call(clusterRouter.getCluster, { clusterId }, { context });

        expect(overview.kubernetes?.capabilities.gateways).toBe(true);

        const project = await call(
            projectsRouter.createProject,
            { name: "routes", clusterId },
            { context },
        );

        const projectId = project.id!;

        expect(await call(clusterRouter.listGateways, { clusterId }, { context })).toMatchObject({
            defaultGateway: null,
            gateways: [{ id: "gateways/private" }, { id: "gateways/public" }],
        });

        await call(
            clusterRouter.setDefaultGateway,
            { clusterId, gateway: "gateways/public" },
            { context },
        );

        // `private` only takes routes from its own namespace.
        expect(
            await call(clusterRouter.listGateways, { clusterId, projectId }, { context }),
        ).toEqual({
            defaultGateway: "gateways/public",
            gateways: [
                {
                    id: "gateways/public",
                    name: "public",
                    namespace: "gateways",
                    listeners: [{ protocol: "HTTP", port: 80, hostname: null }],
                    addresses: [{ type: "IPAddress", value: "203.0.113.10" }],
                },
            ],
        });

        const resource = await call(
            resourcesRouter.createResource,
            {
                projectId,
                name: "route",
                type: "manifests",
                manifests: `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: web
spec:
  parentRefs: [{name: public, namespace: gateways}]
  hostnames: [web.example.com]
  rules: [{backendRefs: [{name: missing, port: 80}]}]
`,
            },
            { context },
        );

        const scope = { clusterId, projectId, resourceId: resource!.id };

        const { id } = await call(
            resourcesRouter.deploy,
            { projectId, resourceId: resource!.id },
            { context },
        );

        const deploying = deployResource(db, id, AbortSignal.timeout(150_000), async () => {});
        const namespace = environmentNamespace(projectId);

        // What a controller would write once it finds the Service missing.
        await vi.waitFor(
            async () => {
                const generation = await kubectl(
                    "-n",
                    namespace,
                    "get",
                    "httproute",
                    "web",
                    "-o",
                    "jsonpath={.metadata.generation}",
                );

                const condition = (type: string, status: string, reason: string) => ({
                    type,
                    status,
                    reason,
                    message: reason === "BackendNotFound" ? "Service missing not found" : "",
                    observedGeneration: Number(generation),
                });

                await kubectl(
                    "-n",
                    namespace,
                    "patch",
                    "httproute",
                    "web",
                    "--subresource=status",
                    "--type=merge",
                    "-p",
                    JSON.stringify({
                        status: {
                            parents: [
                                {
                                    parentRef: { name: "public", namespace: "gateways" },
                                    controllerName: "example.com/test",
                                    conditions: [
                                        condition("Accepted", "True", "Accepted"),
                                        condition("ResolvedRefs", "False", "BackendNotFound"),
                                    ],
                                },
                            ],
                        },
                    }),
                );
            },
            { timeout: 60_000, interval: 500 },
        );

        await deploying;

        const { rows } = await db.$client.query<{ status: string }>(
            "SELECT status FROM deployments WHERE id = $1",
            [id],
        );

        // A route the Gateway can't send anywhere still deploys, with a warning.
        expect(rows[0]?.status).toBe("ready");

        const { rows: logs } = await db.$client.query<{ text: string }>(
            "SELECT text FROM deployment_logs WHERE deployment_id = $1",
            [id],
        );

        expect(logs.map((log) => log.text)).toContain(
            "Warning: HTTPRoute/web has backends that don't resolve on gateways/public: Service missing not found",
        );
        expect(await call(clusterRouter.getRouteStatus, scope, { context })).toEqual({
            routes: [
                {
                    name: "web",
                    problems: [
                        "has backends that don't resolve on gateways/public: Service missing not found",
                    ],
                    waiting: [],
                },
            ],
            ingresses: [],
        });
    }, 180_000);

    it("lists IngressClasses and reports the address an Ingress controller publishes", async () => {
        // What k3s's Traefik ships; the test cluster runs without Traefik.
        await k3s.copyContentToContainer([
            {
                content: YAML.stringify({
                    apiVersion: "networking.k8s.io/v1",
                    kind: "IngressClass",
                    metadata: {
                        name: "traefik",
                        annotations: { "ingressclass.kubernetes.io/is-default-class": "true" },
                    },
                    spec: { controller: "traefik.io/ingress-controller" },
                }),
                target: "/tmp/ingress-class.yaml",
            },
        ]);
        await kubectl("apply", "-f", "/tmp/ingress-class.yaml");

        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const clusterId = cluster!.id;

        // The page's health check turns the capability on with the shipped role.
        const overview = await call(clusterRouter.getCluster, { clusterId }, { context });

        expect(overview.kubernetes?.capabilities.ingress).toBe(true);
        expect(await call(clusterRouter.listIngressClasses, { clusterId }, { context })).toEqual([
            { name: "traefik", controller: "traefik.io/ingress-controller", isDefault: true },
        ]);

        const project = await call(
            projectsRouter.createProject,
            { name: "ingresses", clusterId },
            { context },
        );

        const projectId = project.id!;

        const resource = await call(
            resourcesRouter.createResource,
            {
                projectId,
                name: "ingress",
                type: "manifests",
                manifests: `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
spec:
  ingressClassName: traefik
  rules:
    - host: web.example.com
      http:
        paths: [{path: /, pathType: Prefix, backend: {service: {name: web, port: {number: 80}}}}]
`,
            },
            { context },
        );

        const scope = { clusterId, projectId, resourceId: resource!.id };

        const { id } = await call(
            resourcesRouter.deploy,
            { projectId, resourceId: resource!.id },
            { context },
        );

        await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});

        // No controller runs, so nothing has published an address yet.
        expect(await call(clusterRouter.getRouteStatus, scope, { context })).toEqual({
            routes: [],
            ingresses: [{ name: "web", hostnames: ["web.example.com"], address: null }],
        });

        // What Traefik writes from its LoadBalancer Service.
        await kubectl(
            "-n",
            environmentNamespace(projectId),
            "patch",
            "ingress",
            "web",
            "--subresource=status",
            "--type=merge",
            "-p",
            JSON.stringify({ status: { loadBalancer: { ingress: [{ ip: "203.0.113.20" }] } } }),
        );

        expect(await call(clusterRouter.getRouteStatus, scope, { context })).toEqual({
            routes: [],
            ingresses: [{ name: "web", hostnames: ["web.example.com"], address: "203.0.113.20" }],
        });
    }, 180_000);

    it("follows a rollout's new pods in an open log stream, which carry their workload's label", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const project = await call(
            projectsRouter.createProject,
            { name: "rollout", clusterId: cluster!.id },
            { context },
        );

        const projectId = project.id!;

        const resource = await call(
            resourcesRouter.createResource,
            { projectId, name: "web", type: "manifests", manifests: busybox("web") },
            { context },
        );

        const resourceId = resource!.id;

        const deploy = async (manifests: string) => {
            // What saving the editor writes.
            await db.$client.query("UPDATE resources SET draft_spec = $1 WHERE id = $2", [
                manifests,
                resourceId,
            ]);

            const { id } = await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context },
            );

            await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});
        };

        await deploy(busybox("web"));

        const events = await call(
            resourcesRouter.streamLogs,
            { projectId, resourceId, serviceNames: ["web"] },
            { context, signal: AbortSignal.timeout(150_000) },
        );

        const logs: { message: string; serviceId: string; serviceName: string }[] = [];
        let rollout: Promise<void> | undefined;

        for await (const event of events) {
            if (event.type === "logs") logs.push(...event.logs);

            const messages = logs.map((log) => log.message);

            // The new pod starts after the stream opened, so only the watch finds it.
            rollout ??= messages.includes("hello from clowder")
                ? deploy(busybox("web").replace("hello from clowder", "hello again"))
                : undefined;

            if (messages.includes("hello again")) break;
        }

        await rollout;

        const latest = logs.find((log) => log.message === "hello again");

        expect(latest).toMatchObject({ serviceId: "web", serviceName: "web" });
    }, 300_000);

    it("lists the nodes, and the pods in Clowder's namespaces with why the stuck ones aren't running", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const clusterId = cluster!.id;

        const project = await call(
            projectsRouter.createProject,
            { name: "inventory", clusterId },
            { context },
        );

        const projectId = project.id!;
        const namespace = environmentNamespace(projectId);

        const resource = await call(
            resourcesRouter.createResource,
            { projectId, name: "web", type: "manifests", manifests: busybox("web") },
            { context },
        );

        const { id } = await call(
            resourcesRouter.deploy,
            { projectId, resourceId: resource!.id },
            { context },
        );

        await deployResource(db, id, AbortSignal.timeout(150_000), async () => {});

        // A pod whose image doesn't exist never runs.
        await kubectl(
            "-n",
            namespace,
            "run",
            "stuck",
            "--image=clowder.invalid/missing:1",
            "--overrides",
            JSON.stringify({
                spec: {
                    containers: [
                        {
                            name: "stuck",
                            image: "clowder.invalid/missing:1",
                            resources: { requests: { cpu: "100m", memory: "64Mi" } },
                        },
                    ],
                },
            }),
        );

        let inventory = await call(
            clusterRouter.getKubernetesInventory,
            { clusterId },
            { context },
        );

        for (let tries = 0; inventory.pods.failing === 0 && tries < 60; tries++) {
            await delay(1000);
            inventory = await call(
                clusterRouter.getKubernetesInventory,
                { clusterId },
                { context },
            );
        }

        expect(inventory.nodes).toEqual([
            expect.objectContaining({
                ready: true,
                schedulable: true,
                roles: expect.arrayContaining(["control-plane"]),
                // The stuck pod's requests count, as it is scheduled.
                cpu: expect.objectContaining({ requested: expect.any(Number) }),
                memory: expect.objectContaining({ requested: expect.any(Number) }),
            }),
        ]);
        expect(inventory.nodes![0]!.cpu.requested).toBeGreaterThanOrEqual(0.1);
        expect(inventory.nodes![0]!.memory.requested).toBeGreaterThanOrEqual(64 * 2 ** 20);

        expect(inventory.namespaces).toContainEqual({
            name: namespace,
            project: "inventory",
            projectId,
            environment: "production",
            environmentId: projectId,
            pods: { running: 1, pending: 0, failing: 1 },
        });
        expect(inventory.problems).toContainEqual(
            expect.objectContaining({
                name: "stuck",
                namespace,
                reason: expect.stringMatching(/ErrImagePull|ImagePullBackOff/u),
            }),
        );

        // An API key as narrow as a member's grants can be.
        const limited = (projects: Map<string, null>) =>
            call(
                clusterRouter.getKubernetesInventory,
                { clusterId },
                {
                    context: {
                        ...context,
                        apiKey: {
                            id: "limited",
                            name: "Limited",
                            organizationId: context.session!.session.activeOrganizationId!,
                            permissions: { clusters: ["read"], resources: ["read"] },
                            targets: { scope: "selected", projects },
                        },
                    },
                },
            );

        // Without the secrets permission a pod's message, which names its image, stays out.
        const own = await limited(new Map([[projectId, null]]));
        expect(own.namespaces.map(({ name }) => name)).toEqual([namespace]);
        expect(own.problems).toEqual([
            expect.objectContaining({
                name: "stuck",
                reason: expect.stringMatching(/^(?:ErrImagePull|ImagePullBackOff)$/u),
            }),
        ]);

        // Other projects' pods don't show at all.
        const other = await limited(new Map([[randomUUID(), null]]));
        expect(other).toMatchObject({ namespaces: [], problems: [], pods: { failing: 0 } });

        await kubectl("-n", namespace, "delete", "pod", "stuck", "--wait=false");
        await call(projectsRouter.deleteProject, { projectId }, { context });
    }, 300_000);

    it("stores what the worker's health check finds, and lists ask only whether the API server answers", async () => {
        const {
            rows: [cluster],
        } = await db.$client.query<{ id: string }>(
            "SELECT id FROM clusters WHERE kind = 'kubernetes'",
        );

        const clusterId = cluster!.id;

        await db.$client.query(
            "UPDATE kubernetes_clusters SET distribution = NULL, capabilities = NULL WHERE cluster_id = $1",
            [clusterId],
        );

        await runHealthCheck(db, AbortSignal.timeout(60_000), clusterId);

        const { items } = await call(clusterRouter.listClusters, undefined, { context });

        expect(items).toEqual([
            expect.objectContaining({
                id: clusterId,
                distribution: "k3s",
                capabilities: expect.objectContaining({ exec: true, volumes: true }),
            }),
        ]);

        expect(await call(clusterRouter.healthz, { clusterId }, { context })).toMatchObject({
            status: "healthy",
        });

        // Access the last check found missing shows in the lists too.
        await db
            .update(kubernetesClusters)
            .set({ missingAccess: ["patch apps/deployments"] })
            .where(eq(kubernetesClusters.clusterId, clusterId));

        expect(await call(clusterRouter.healthz, { clusterId }, { context })).toMatchObject({
            status: "degraded",
            issues: ["The token can't patch apps/deployments."],
        });

        await db
            .update(kubernetesClusters)
            .set({ missingAccess: [] })
            .where(eq(kubernetesClusters.clusterId, clusterId));

        // A revoked token reads as unknown in the lists.
        await db
            .update(kubernetesClusters)
            .set({ token: "revoked" })
            .where(eq(kubernetesClusters.clusterId, clusterId));

        try {
            expect(await call(clusterRouter.healthz, { clusterId }, { context })).toBeNull();
        } finally {
            await db
                .update(kubernetesClusters)
                .set({ token: credentials.token })
                .where(eq(kubernetesClusters.clusterId, clusterId));
        }
    }, 120_000);

    it("keeps a capability's stored value when its probe fails, and stores the others", async () => {
        const [stored] = await db
            .select({ clusterId: kubernetesClusters.clusterId })
            .from(kubernetesClusters)
            .limit(1);

        const clusterId = stored!.clusterId;

        const all = {
            exec: true,
            volumes: true,
            gateways: true,
            ingress: true,
            observability: true,
            workloads: true,
        };

        const none = {
            exec: false,
            volumes: false,
            gateways: false,
            ingress: false,
            observability: false,
            workloads: false,
        };

        await setKubernetesClusterCheck(db, clusterId, "k3s", all, [], []);
        await setKubernetesClusterCheck(db, clusterId, "k3s", none, ["volumes"], []);

        const [row] = await db
            .select({ capabilities: kubernetesClusters.capabilities })
            .from(kubernetesClusters)
            .where(eq(kubernetesClusters.clusterId, clusterId));

        expect(row?.capabilities).toEqual({ ...none, volumes: true });
    });

    it("connects a namespace-scoped cluster with RoleBindings and restricts projects and environments to those namespaces", async () => {
        const nsProd = `api-prod-${randomUUID().slice(0, 8)}`;
        const nsStaging = `api-staging-${randomUUID().slice(0, 8)}`;
        const nsOther = `api-other-${randomUUID().slice(0, 8)}`;

        await kubectl("create", "namespace", nsProd);
        await kubectl("create", "namespace", nsStaging);
        await kubectl("create", "namespace", nsOther);

        const shell = async (command: string) => {
            const { exitCode, output } = await k3s.exec(["sh", "-c", command]);

            expect(exitCode, output).toBe(0);
        };

        const yaml = await readFile(
            resolve(import.meta.dirname, "../../packages/kubernetes/src/service-account.yaml"),
            "utf8",
        );

        const runConnectCommand = (namespaces: string[]) =>
            shell(connectCommand(limitServiceAccount(yaml, namespaces), namespaces));

        const connect = (token = credentials.token, server = credentials.server) =>
            call(
                clusterRouter.createKubernetesCluster,
                {
                    name: "scoped-k3s",
                    server,
                    token,
                    certificate: credentials.certificate ?? undefined,
                    namespaces: [nsProd, nsStaging],
                },
                { context },
            );

        await expect(connect(undefined, "https://127.0.0.1:16443/")).rejects.toMatchObject({
            message: expect.stringContaining("Use the server's address on the network"),
        });

        // The first run's list had one more, which the second takes away.
        await runConnectCommand([nsProd, nsStaging, nsOther]);
        await runConnectCommand([nsProd, nsStaging]);
        expect(
            await kubectl(
                "get",
                "rolebinding",
                "-A",
                "-l",
                "clowder.run/limited=true",
                "-o",
                "name",
            ),
        ).toBe(
            "rolebinding.rbac.authorization.k8s.io/clowder\nrolebinding.rbac.authorization.k8s.io/clowder",
        );

        // Still bound cluster-wide, from how the other tests connect.
        await expect(connect()).rejects.toMatchObject({
            message: expect.stringContaining("kubectl delete clusterrolebinding clowder"),
        });
        await kubectl("delete", "clusterrolebinding", "clowder");

        await kubectl("-n", "clowder-system", "create", "serviceaccount", "not-shipped");
        await expect(
            connect(await kubectl("-n", "clowder-system", "create", "token", "not-shipped")),
        ).rejects.toMatchObject({ message: expect.stringContaining("Use the token") });

        // The API server sees the binding go a moment later.
        const cluster = await vi.waitFor(() => connect(), { timeout: 10_000, interval: 500 });

        expect(cluster.namespaces).toEqual([nsProd, nsStaging]);
        expect(cluster.capabilities.exec).toBe(true);

        const overview = await call(
            clusterRouter.getCluster,
            { clusterId: cluster.id },
            { context },
        );

        expect(overview.kubernetes?.namespaces).toEqual([nsProd, nsStaging]);
        expect(overview.diagnostics?.status).toBe("healthy");

        // Projects on a scoped cluster must pick one of its allowed namespaces.
        await expect(
            call(
                projectsRouter.createProject,
                { name: "no-ns", clusterId: cluster.id },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await expect(
            call(
                projectsRouter.createProject,
                { name: "wrong-ns", clusterId: cluster.id, namespace: nsOther },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const project = await call(
            projectsRouter.createProject,
            { name: "scoped-app", clusterId: cluster.id, namespace: nsProd },
            { context },
        );

        // Environments must also pick an unused allowed namespace.
        await expect(
            call(
                environmentsRouter.createEnvironment,
                { projectId: project.id, name: "staging" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await expect(
            call(
                environmentsRouter.createEnvironment,
                { projectId: project.id, name: "staging", namespace: nsProd },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        const staging = await call(
            environmentsRouter.createEnvironment,
            { projectId: project.id, name: "staging", namespace: nsStaging },
            { context },
        );

        expect(staging.namespace).toBe(nsStaging);

        expect(
            await call(clusterRouter.listNamespaces, { clusterId: cluster.id }, { context }),
        ).toEqual([
            { name: nsProd, usedBy: "scoped-app / production" },
            { name: nsStaging, usedBy: "scoped-app / staging" },
        ]);

        const setNamespaces = (namespaces: string[]) =>
            call(clusterRouter.setNamespaces, { clusterId: cluster.id, namespaces }, { context });

        // One in use stays, and a new one needs its RoleBinding first.
        await expect(setNamespaces([nsProd])).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(setNamespaces([nsProd, nsStaging, nsOther])).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: expect.stringContaining(`can't deploy into ${nsOther}`),
        });

        // One of the same name that someone else made is left alone, by every command.
        await kubectl(
            "-n",
            nsOther,
            "create",
            "rolebinding",
            "clowder",
            "--clusterrole=view",
            "--user=someone",
        );
        expect((await k3s.exec(["sh", "-c", bindNamespacesCommand([nsOther])])).exitCode).not.toBe(
            0,
        );
        await shell(unbindNamespacesCommand([nsOther]));
        await runConnectCommand([nsProd, nsStaging]);
        await kubectl("-n", nsOther, "delete", "rolebinding", "clowder");

        await shell(bindNamespacesCommand([nsOther]));
        await setNamespaces([nsProd, nsStaging, nsOther]);

        expect(
            await call(clusterRouter.listNamespaces, { clusterId: cluster.id }, { context }),
        ).toContainEqual({ name: nsOther, usedBy: null });

        // The edit's RoleBinding is found like the first ones.
        await runConnectCommand([nsProd, nsStaging]);
        await expect(
            vi.waitFor(
                async () => {
                    const { missing } = await checkCluster(
                        kubernetesClient(credentials),
                        undefined,
                        [nsProd, nsOther],
                    );

                    expect(missing).toEqual([`deploy into ${nsOther}`]);
                },
                { timeout: 10_000, interval: 500 },
            ),
        ).resolves.toBeUndefined();
    }, 60_000);
});
