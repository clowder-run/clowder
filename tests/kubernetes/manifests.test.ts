import { describe, expect, it } from "vite-plus/test";
import { capabilityMissing } from "../../packages/api/src/index";
import {
    ManifestError,
    parseManifests,
    prepareObjects,
    projectNamespace,
} from "../../packages/kubernetes/src/manifests";
import { resolveTypes, resourceKey } from "../../packages/kubernetes/src/apply";
import { kubernetesDistribution } from "../../packages/kubernetes/src/check";
import { describePod, podProblems } from "../../packages/kubernetes/src/pods";
import { rolloutState } from "../../packages/kubernetes/src/rollout";

const deployment = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  labels:
    app: web
spec:
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: nginx:alpine
`;

describe("parseManifests", () => {
    it("reads every document and skips empty ones", () => {
        const objects = parseManifests(
            `---\n${deployment}---\n---\napiVersion: v1\nkind: Service\nmetadata:\n  name: web\n`,
        );

        expect(objects.map((object) => `${object.kind}/${object.metadata.name}`)).toEqual([
            "Deployment/web",
            "Service/web",
        ]);
    });

    it.each([
        ["invalid YAML", "kind: [", "Document 1 isn't valid YAML"],
        [
            "a missing name",
            "apiVersion: v1\nkind: Service\nmetadata: {}\n",
            "isn't a Kubernetes object",
        ],
        [
            "generateName instead of a name",
            "apiVersion: v1\nkind: Pod\nmetadata:\n  generateName: web-\n",
            "isn't a Kubernetes object",
        ],
        [
            "a list",
            "apiVersion: v1\nkind: List\nmetadata:\n  name: all\nitems: []\n",
            "write each object as its own document",
        ],
        ["a duplicate", `${deployment}---\n${deployment}`, "Deployment/web is defined twice"],
        [
            "two workloads with one name",
            `${deployment}---\n${deployment.replace("kind: Deployment", "kind: StatefulSet")}`,
            "Deployment/web and StatefulSet/web share a name",
        ],
    ])("rejects %s", (_, text, message) => {
        expect(() => parseManifests(text)).toThrow(ManifestError);
        expect(() => parseManifests(text)).toThrow(message);
    });
});

describe("prepareObjects", () => {
    const namespace = projectNamespace("0B8F3E5C-1D2A-4F6B-9C7D-8E9F0A1B2C3D");

    it("puts objects in the project's namespace and labels them and their pods", () => {
        const [prepared] = prepareObjects(parseManifests(deployment), namespace, "resource-1");

        expect(namespace).toBe("clowder-0b8f3e5c-1d2a-4f6b-9c7d-8e9f0a1b2c3d");
        expect(prepared).toMatchObject({
            metadata: {
                name: "web",
                namespace,
                labels: {
                    app: "web",
                    "app.kubernetes.io/managed-by": "clowder",
                    "clowder.run/resource": "resource-1",
                },
            },
            spec: {
                // The selector stays as written: the added label is only on the template.
                selector: { matchLabels: { app: "web" } },
                template: {
                    metadata: { labels: { app: "web", "clowder.run/resource": "resource-1" } },
                },
            },
        });
    });

    it("leaves objects without a pod template alone beyond their own labels", () => {
        const [service] = prepareObjects(
            parseManifests(
                "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  ports: []\n",
            ),
            namespace,
            "resource-1",
        );

        expect(service).toEqual({
            apiVersion: "v1",
            kind: "Service",
            metadata: {
                name: "web",
                namespace,
                labels: {
                    "app.kubernetes.io/managed-by": "clowder",
                    "clowder.run/resource": "resource-1",
                },
            },
            spec: { ports: [] },
        });
    });

    it("labels the pods a CronJob's jobs start", () => {
        const cronJob = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: backup
spec:
  schedule: "0 3 * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
            - name: backup
              image: busybox
`;

        const [prepared] = prepareObjects(parseManifests(cronJob), namespace, "resource-1");

        expect(prepared).toMatchObject({
            spec: {
                schedule: "0 3 * * *",
                jobTemplate: {
                    spec: {
                        template: {
                            metadata: { labels: { "clowder.run/resource": "resource-1" } },
                            spec: { restartPolicy: "OnFailure" },
                        },
                    },
                },
            },
        });
    });

    it("rejects an object that names another namespace", () => {
        const text =
            "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\n  namespace: kube-system\n";

        expect(() => prepareObjects(parseManifests(text), namespace, "resource-1")).toThrow(
            'Service/web sets namespace "kube-system"',
        );
    });
});

describe("rolloutState", () => {
    const status = (
        fields: Record<string, number | string>,
        conditions: { type: string; reason?: string }[] = [],
    ) => ({
        metadata: { generation: 2 },
        spec: { replicas: 2, updateStrategy: {} },
        status: {
            observedGeneration: 2,
            replicas: 0,
            updatedReplicas: 0,
            readyReplicas: 0,
            availableReplicas: 0,
            desiredNumberScheduled: 0,
            updatedNumberScheduled: 0,
            numberAvailable: 0,
            conditions,
            ...fields,
        },
    });

    it("waits until the controller has seen the latest generation", () => {
        expect(
            rolloutState(
                "Deployment",
                status({
                    observedGeneration: 1,
                    replicas: 2,
                    updatedReplicas: 2,
                    availableReplicas: 2,
                }),
            ),
        ).toBe("progressing");
    });

    it("follows a Deployment until every replica is updated and available", () => {
        expect(
            rolloutState(
                "Deployment",
                status({ replicas: 3, updatedReplicas: 2, availableReplicas: 2 }),
            ),
        ).toBe("progressing");
        expect(
            rolloutState(
                "Deployment",
                status({ replicas: 2, updatedReplicas: 2, availableReplicas: 2 }),
            ),
        ).toBe("ready");
    });

    it("fails a Deployment past its progress deadline", () => {
        const stuck = status({ replicas: 2, updatedReplicas: 2 }, [
            { type: "Progressing", reason: "ProgressDeadlineExceeded" },
        ]);

        expect(rolloutState("Deployment", stuck)).toBe("failed");
    });

    it("waits for a StatefulSet to finish its revision", () => {
        const ready = { readyReplicas: 2, updatedReplicas: 2 };

        expect(
            rolloutState(
                "StatefulSet",
                status({ ...ready, currentRevision: "a", updateRevision: "b" }),
            ),
        ).toBe("progressing");
        expect(
            rolloutState(
                "StatefulSet",
                status({ ...ready, currentRevision: "b", updateRevision: "b" }),
            ),
        ).toBe("ready");
    });

    it("counts a partitioned StatefulSet as done once the pods above the partition updated", () => {
        const partitioned = (updatedReplicas: number) => {
            const value = status({
                readyReplicas: 3,
                updatedReplicas,
                currentRevision: "a",
                updateRevision: "b",
            });

            value.spec.replicas = 3;

            return {
                ...value,
                spec: { ...value.spec, updateStrategy: { rollingUpdate: { partition: 2 } } },
            };
        };

        expect(rolloutState("StatefulSet", partitioned(0))).toBe("progressing");
        expect(rolloutState("StatefulSet", partitioned(1))).toBe("ready");
    });

    it("waits for a DaemonSet to be available on every scheduled node", () => {
        const scheduled = { desiredNumberScheduled: 3, updatedNumberScheduled: 3 };

        expect(rolloutState("DaemonSet", status({ ...scheduled, numberAvailable: 2 }))).toBe(
            "progressing",
        );
        expect(rolloutState("DaemonSet", status({ ...scheduled, numberAvailable: 3 }))).toBe(
            "ready",
        );
    });
});

describe("podProblems", () => {
    it("names pods no node takes and containers stuck waiting", () => {
        expect(
            podProblems([
                {
                    metadata: { name: "web-1" },
                    spec: { containers: [] },
                    status: {
                        conditions: [
                            {
                                type: "PodScheduled",
                                status: "False",
                                reason: "Unschedulable",
                                message: "0/1 nodes are available",
                            },
                        ],
                        containerStatuses: [],
                    },
                },
                {
                    metadata: { name: "web-2" },
                    spec: { containers: [] },
                    status: {
                        conditions: [{ type: "PodScheduled", status: "True" }],
                        containerStatuses: [
                            { state: { waiting: { reason: "ImagePullBackOff" } } },
                            { state: {} },
                        ],
                    },
                },
            ]),
        ).toEqual(["web-1: Unschedulable (0/1 nodes are available)", "web-2: ImagePullBackOff"]);
    });
});

describe("resourceKey", () => {
    const type = (apiVersion: string, plural: string) => ({
        apiVersion,
        kind: "Widget",
        plural,
        namespaced: true,
    });

    it("tells groups that share a plural apart, but not versions of one group", () => {
        expect(resourceKey(type("alpha.example.com/v1", "widgets"))).not.toBe(
            resourceKey(type("beta.example.com/v1", "widgets")),
        );
        expect(resourceKey(type("alpha.example.com/v1", "widgets"))).toBe(
            resourceKey(type("alpha.example.com/v2", "widgets")),
        );
        expect(resourceKey(type("v1", "services"))).toBe("/services");
    });
});

describe("resolveTypes", () => {
    it("rejects one object written under two versions of its API", async () => {
        const widget = (version: string) =>
            `apiVersion: example.com/${version}\nkind: Widget\nmetadata:\n  name: main\n`;

        const objects = parseManifests(`${widget("v1")}---\n${widget("v2")}`);

        // Both versions are served, and they are the same objects underneath.
        const discover = async (apiVersion: string, kind: string) => ({
            apiVersion,
            kind,
            plural: "widgets",
            namespaced: true,
        });

        await expect(resolveTypes(discover, objects)).rejects.toThrow(
            new ManifestError("Widget/main is defined twice."),
        );
    });
});

describe("describePod", () => {
    it("prints a pod like kubectl describe, with each container's state", () => {
        const text = describePod({
            metadata: {
                name: "web-1",
                namespace: "clowder-p",
                labels: { app: "web", tier: "front" },
            },
            spec: {
                nodeName: "k3s",
                containers: [
                    {
                        name: "web",
                        image: "nginx:alpine",
                        ports: [{ containerPort: 80 }],
                        resources: { limits: { memory: "128Mi" } },
                    },
                ],
            },
            status: {
                phase: "Running",
                podIP: "10.42.0.9",
                hostIP: "172.18.0.2",
                conditions: [{ type: "Ready", status: "True" }],
                containerStatuses: [
                    {
                        name: "web",
                        ready: true,
                        restartCount: 2,
                        state: { running: { startedAt: "2026-12-01T15:00:00Z" } },
                        lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } },
                    },
                ],
            },
        });

        expect(text).toBe(
            [
                "Name:               web-1",
                "Namespace:          clowder-p",
                "Node:               k3s/172.18.0.2",
                "Labels:             app=web",
                "                    tier=front",
                "Status:             Running",
                "IP:                 10.42.0.9",
                "Containers:",
                "  web:",
                "    Image:          nginx:alpine",
                "    Ports:          80/TCP",
                "    State:          Running",
                "      Started:      2026-12-01T15:00:00Z",
                "    Last State:     Terminated",
                "      Reason:       OOMKilled",
                "      Exit Code:    137",
                "    Ready:          True",
                "    Restart Count:  2",
                "    Limits:",
                "      memory:       128Mi",
                "Conditions:",
                "  Type   Status",
                "  Ready  True",
            ].join("\n"),
        );
    });
});

describe("kubernetesDistribution", () => {
    it("tells distributions apart by their version suffix", () => {
        expect(kubernetesDistribution("v1.31.2+k3s1")).toBe("k3s");
        expect(kubernetesDistribution("v1.31.4+rke2r1")).toBe("rke2");
        expect(kubernetesDistribution("v1.30.5-gke.1014001")).toBe("gke");
        expect(kubernetesDistribution("v1.30.4-eks-a737599")).toBe("eks");
        expect(kubernetesDistribution("v1.30.6")).toBe("kubernetes");
    });
});

describe("capabilityMissing", () => {
    const capabilities = { exec: false, volumes: true, gateways: false, observability: false };

    it("passes a capability the cluster has", () => {
        expect(() => capabilityMissing(capabilities, "volumes")).not.toThrow();
    });

    it("names the permission and how to grant it", () => {
        expect(() => capabilityMissing(capabilities, "exec")).toThrow(
            expect.objectContaining({
                code: "PRECONDITION_FAILED",
                message:
                    "This needs permission to create pods/exec. Re-apply clowder.yaml to grant it, then reload the cluster's page.",
            }),
        );
    });

    it("names what to install when no permission is missing", () => {
        expect(() => capabilityMissing(capabilities, "gateways")).toThrow(
            "This needs the Gateway API.",
        );
    });

    it("treats a cluster that hasn't been checked yet as missing it", () => {
        expect(() => capabilityMissing(null, "volumes")).toThrow(
            "This needs a default StorageClass and permission to list storage.k8s.io/storageclasses. Re-apply clowder.yaml to grant it, then reload the cluster's page.",
        );
    });
});
