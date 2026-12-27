import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { capabilityMissing } from "../../packages/api/src/index";
import {
    ManifestError,
    parseManifests,
    prepareObjects,
    environmentNamespace,
    RESOURCE_LABEL,
    stopBlocker,
    type KubernetesObject,
} from "../../packages/kubernetes/src/manifests";
import { keepJobTemplate, resolveTypes, resourceKey } from "../../packages/kubernetes/src/apply";
import { definesClaim, manifestsUseClaim } from "../../packages/kubernetes/src/claims";
import { kubernetesDistribution } from "../../packages/kubernetes/src/check";
import {
    manifestDatabase,
    withExternalService,
    withoutExternalService,
} from "../../packages/kubernetes/src/databases";
import {
    execExitCode,
    execFrame,
    resizeFrame,
    shellOutput,
} from "../../packages/kubernetes/src/exec";
import {
    admittingListeners,
    gatewaySchema,
    routeSchema,
    routeState,
} from "../../packages/kubernetes/src/gateways";
import {
    ingressClassInfo,
    ingressClassSchema,
    ingressSchema,
    ingressState,
} from "../../packages/kubernetes/src/ingresses";
import { renderComponents } from "../../packages/kubernetes/src/monitoring";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    describePod,
    execPod,
    labelSelectorQuery,
    logWorkloadNames,
    podProblems,
    podWorkload,
    workloadNames,
    workloadOf,
    type Pod,
} from "../../packages/kubernetes/src/pods";
import type { KubernetesClient } from "../../packages/kubernetes/src/client";
import { rolloutState, waitForRollout } from "../../packages/kubernetes/src/rollout";
import {
    applyReferences,
    extractReferences,
    REFERENCES_ANNOTATION,
} from "../../packages/kubernetes/src/references";
import * as v from "valibot";
import YAML from "yaml";

const secretSchema = v.object({ data: v.record(v.string(), v.string()) });

const containerSchema = v.object({ env: v.array(v.looseObject({ name: v.string() })) });

// Just the Deployment fields these tests read.
const podSchema = v.object({
    spec: v.object({
        template: v.object({
            metadata: v.optional(
                v.object({ annotations: v.optional(v.record(v.string(), v.string())) }),
            ),
            spec: v.object({
                containers: v.array(containerSchema),
                initContainers: v.optional(v.array(containerSchema), []),
            }),
        }),
    }),
});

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
    const namespace = environmentNamespace("0B8F3E5C-1D2A-4F6B-9C7D-8E9F0A1B2C3D");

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

    it("labels a workload's pods with its name, but not a bare Job's, whose template can't change", () => {
        const job = `apiVersion: batch/v1
kind: Job
metadata:
  name: migrate
spec:
  template:
    spec:
      restartPolicy: Never
`;

        const [web, migrate] = prepareObjects(
            parseManifests(`${deployment}---\n${job}`),
            namespace,
            "resource-1",
        );

        // Only the template: a selector can't change once applied.
        expect(web?.spec).toEqual({
            replicas: 1,
            selector: { matchLabels: { app: "web" } },
            template: {
                metadata: {
                    labels: {
                        app: "web",
                        "app.kubernetes.io/managed-by": "clowder",
                        "clowder.run/resource": "resource-1",
                        "clowder.run/workload": "web",
                    },
                },
                spec: { containers: [{ name: "web", image: "nginx:alpine" }] },
            },
        });
        expect(web?.metadata.labels).not.toHaveProperty("clowder.run/workload");
        expect(migrate?.spec).toEqual({
            template: {
                metadata: {
                    labels: {
                        "app.kubernetes.io/managed-by": "clowder",
                        "clowder.run/resource": "resource-1",
                    },
                },
                spec: { restartPolicy: "Never" },
            },
        });

        // A label value is at most 63 characters; such a workload's pods are matched by name.
        const [long] = prepareObjects(
            parseManifests(deployment.replace("  name: web\n", `  name: ${"w".repeat(64)}\n`)),
            namespace,
            "resource-1",
        );

        expect(long).not.toMatchObject({
            spec: {
                template: { metadata: { labels: { "clowder.run/workload": expect.anything() } } },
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
                            metadata: {
                                labels: {
                                    "clowder.run/resource": "resource-1",
                                    "clowder.run/workload": "backup",
                                },
                            },
                            spec: { restartPolicy: "OnFailure" },
                        },
                    },
                },
            },
        });
    });

    it("labels a StatefulSet's claim templates and refuses a policy that deletes their claims", () => {
        const statefulSet = (policy: string) => `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
spec:
${policy}  template:
    spec:
      containers:
        - name: main
          image: postgres:18
  volumeClaimTemplates:
    - metadata:
        name: data
        labels: { tier: storage }
      spec: { resources: { requests: { storage: 1Gi } } }
`;

        const [prepared] = prepareObjects(parseManifests(statefulSet("")), namespace, "resource-1");

        expect(prepared).toMatchObject({
            spec: {
                volumeClaimTemplates: [
                    {
                        metadata: {
                            name: "data",
                            labels: { tier: "storage", "clowder.run/resource": "resource-1" },
                        },
                    },
                ],
            },
        });
        expect(definesClaim([prepared!], "data-db-0")).toBe(true);
        expect(definesClaim([prepared!], "data-db-12")).toBe(true);
        expect(definesClaim([prepared!], "data-db")).toBe(false);
        expect(definesClaim([prepared!], "data-other-0")).toBe(false);

        // Retain is the default, and keeps them.
        expect(() =>
            prepareObjects(
                parseManifests(
                    statefulSet("  persistentVolumeClaimRetentionPolicy: { whenScaled: Retain }\n"),
                ),
                namespace,
                "resource-1",
            ),
        ).not.toThrow();
        expect(() =>
            prepareObjects(
                parseManifests(
                    statefulSet(
                        "  persistentVolumeClaimRetentionPolicy: { whenDeleted: Delete }\n",
                    ),
                ),
                namespace,
                "resource-1",
            ),
        ).toThrow("StatefulSet/db deletes its PersistentVolumeClaims");
    });

    it("counts a claim any pod names in its volumes, whichever containers mount it", () => {
        const volume = `      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: kept
`;

        // A suspended CronJob mounting it only from an init container still needs it.
        const cronJob = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: backup
spec:
  suspend: true
  schedule: "@daily"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: Never
          initContainers:
            - name: copy
              image: busybox
              volumeMounts:
                - { name: data, mountPath: /data }
          containers:
            - name: main
              image: busybox
${volume.replaceAll(/^/gmu, "    ")}`;

        const pod = `apiVersion: v1
kind: Pod
metadata:
  name: shell
spec:
  containers:
    - name: main
      image: busybox
${volume.replaceAll(/^ {4}/gmu, "")}`;

        // Named in the pod's volumes but mounted by no container.
        const unmounted = `${deployment}${volume}`;

        for (const manifests of [cronJob, pod, unmounted])
            expect(manifestsUseClaim(manifests, "kept")).toBe(true);

        expect(manifestsUseClaim(unmounted, "other")).toBe(false);
        expect(manifestsUseClaim(deployment, "kept")).toBe(false);
    });

    it("owns replicas and suspend, so a deploy undoes a Stop, but not an autoscaler's replicas", () => {
        const autoscaler = `apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: web
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: web }
  maxReplicas: 3
`;

        const cronJob = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: backup
spec:
  schedule: "0 3 * * *"
  jobTemplate: { spec: { template: { spec: { containers: [] } } } }
`;

        const [web, backup] = prepareObjects(
            parseManifests([deployment, cronJob].join("---\n")),
            namespace,
            "resource-1",
        );

        expect(web).toMatchObject({ spec: { replicas: 1 } });
        expect(backup).toMatchObject({ spec: { suspend: false } });

        const [kept] = prepareObjects(
            parseManifests(
                deployment.replace("spec:\n  selector", "spec:\n  replicas: 3\n  selector"),
            ),
            namespace,
            "resource-1",
        );

        expect(kept).toMatchObject({ spec: { replicas: 3 } });

        const [scaled] = prepareObjects(
            parseManifests([deployment, autoscaler].join("---\n")),
            namespace,
            "resource-1",
        );

        expect(scaled).not.toHaveProperty("spec.replicas");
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

    it("waits for an OnDelete DaemonSet's pods to run, not to be replaced", () => {
        const state = (numberAvailable: number) =>
            rolloutState("DaemonSet", {
                ...status({ desiredNumberScheduled: 2, numberAvailable }),
                spec: { replicas: 1, updateStrategy: { type: "OnDelete" } },
            });

        expect(state(0)).toBe("progressing");
        expect(state(2)).toBe("ready");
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

describe("waitForRollout", () => {
    const deployments = {
        apiVersion: "apps/v1",
        kind: "Deployment",
        plural: "deployments",
        namespaced: true,
    };

    const deployment = (state: string) => ({
        metadata: { generation: 1 },
        spec: { replicas: 1 },
        status: {
            observedGeneration: 1,
            replicas: 1,
            updatedReplicas: state === "ready" ? 1 : 0,
            availableReplicas: state === "ready" ? 1 : 0,
            conditions: [
                ...(state === "failed"
                    ? [{ type: "Progressing", reason: "ProgressDeadlineExceeded" }]
                    : []),
                ...(state === "refused"
                    ? [{ type: "ReplicaFailure", status: "True", message: "violates PodSecurity" }]
                    : []),
            ],
        },
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    // Answers each poll with the next of `states`, the last one from then on, and counts them.
    // The clock moves 25 seconds per poll.
    async function rollout(states: string[]) {
        let polls = 0;
        vi.useFakeTimers({ toFake: ["Date"], now: 0 });

        const client: KubernetesClient = {
            request: () => Promise.reject(new Error("not used")),
            websocket: () => {
                throw new Error("not used");
            },
            send: () => Promise.reject(new Error("not used")),
            json: async (schema) => {
                vi.setSystemTime(polls * 25_000);

                return v.parse(
                    schema,
                    deployment(states[Math.min(polls++, states.length - 1)] ?? ""),
                );
            },
        };

        const result = await waitForRollout(
            client,
            deployments,
            "clowder-p",
            "web",
            600_000,
            undefined,
            1,
        );

        return { ...result, polls };
    }

    it("ignores a deadline condition the next poll no longer shows", async () => {
        expect(await rollout(["failed", "ready"])).toEqual({ state: "ready", polls: 2 });
    });

    it("needs two failed polls in a row", async () => {
        expect(await rollout(["failed", "progressing", "failed", "failed"])).toEqual({
            state: "failed",
            polls: 4,
        });
    });

    it("fails when the deadline condition stays", async () => {
        expect(await rollout(["failed", "failed"])).toEqual({ state: "failed", polls: 2 });
    });

    it("fails with the reason when the API server keeps refusing the pods", async () => {
        expect(await rollout(["refused"])).toEqual({
            state: "failed",
            reason: "violates PodSecurity",
            polls: 4,
        });
    });

    it("waits out a refusal that passes", async () => {
        expect(
            await rollout(["refused", "refused", "progressing", "refused", "refused", "ready"]),
        ).toEqual({ state: "ready", polls: 6 });
    });
});

describe("stopBlocker", () => {
    it("names a DaemonSet or an autoscaled workload, which Stop can't take to zero", () => {
        const autoscaler = `apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: web
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: web }
`;

        expect(stopBlocker(parseManifests(deployment))).toBeUndefined();
        expect(stopBlocker(parseManifests([deployment, autoscaler].join("---\n")))).toBe(
            "Deployment/web is scaled by a HorizontalPodAutoscaler.",
        );
        expect(
            stopBlocker(parseManifests(deployment.replace("kind: Deployment", "kind: DaemonSet"))),
        ).toBe("DaemonSet/web runs on every node and can't be stopped.");
    });
});

describe("podProblems", () => {
    it("names pods no node takes and containers stuck waiting", () => {
        expect(
            podProblems([
                {
                    metadata: { name: "web-1", uid: "web-1" },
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
                    metadata: { name: "web-2", uid: "web-2" },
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

    it("names a failing init container first, but not ones running or waiting their turn", () => {
        expect(
            podProblems([
                {
                    metadata: { name: "web-1", uid: "web-1" },
                    spec: { containers: [] },
                    status: {
                        conditions: [],
                        initContainerStatuses: [
                            { state: { terminated: { reason: "Completed", exitCode: 0 } } },
                            { state: { terminated: { exitCode: 2 } } },
                            { state: { running: {} } },
                            { state: { waiting: { reason: "PodInitializing" } } },
                        ],
                        containerStatuses: [{ state: { waiting: { reason: "PodInitializing" } } }],
                    },
                },
            ]),
        ).toEqual(["web-1: Exit code 2", "web-1: PodInitializing"]);
    });
});

describe("execPod", () => {
    const pod = (name: string, state: "running" | "waiting", ready: boolean): Pod => ({
        metadata: { name, uid: name },
        spec: { containers: [{ name: "db" }, { name: "sidecar" }] },
        status: {
            phase: "Running",
            conditions: [],
            containerStatuses: [
                { name: "sidecar", ready: true, state: { running: {} } },
                {
                    name: "db",
                    ready,
                    state:
                        state === "running"
                            ? { running: {} }
                            : { waiting: { reason: "CrashLoopBackOff" } },
                },
            ],
        },
    });

    it("skips a Running pod whose first container crash-loops and prefers a ready one", () => {
        const crashing = pod("postgres-0", "waiting", false);
        const starting = pod("postgres-1", "running", false);
        const ready = pod("postgres-2", "running", true);

        expect(execPod([crashing, starting, ready], ["postgres"], "postgres")).toBe(ready);
        expect(execPod([crashing, starting], ["postgres"], "postgres")).toBe(starting);
        expect(execPod([crashing], ["postgres"], "postgres")).toBeUndefined();
        expect(execPod([ready], ["postgres", "web"], "web")).toBeUndefined();
    });
});

describe("labelSelectorQuery", () => {
    it("writes labels and every kind of expression as the API reads them", () => {
        expect(
            labelSelectorQuery({
                matchLabels: { app: "web" },
                matchExpressions: [
                    { key: "tier", operator: "In", values: ["front", "edge"] },
                    { key: "track", operator: "NotIn", values: ["canary"] },
                    { key: "team", operator: "Exists" },
                    { key: "legacy", operator: "DoesNotExist" },
                ],
            }),
        ).toBe("app=web,tier in (front,edge),track notin (canary),team,!legacy");
    });

    it("picks no pod for an empty selector or an expression Kubernetes doesn't have", () => {
        expect(labelSelectorQuery({})).toBeNull();
        expect(labelSelectorQuery({ matchLabels: {}, matchExpressions: [] })).toBeNull();
        expect(
            labelSelectorQuery({
                matchLabels: { app: "web" },
                matchExpressions: [{ key: "tier", operator: "Gt", values: ["1"] }],
            }),
        ).toBeNull();
        expect(
            labelSelectorQuery({ matchExpressions: [{ key: "tier", operator: "In", values: [] }] }),
        ).toBeNull();
    });
});

describe("logWorkloadNames", () => {
    const spec = `apiVersion: batch/v1
kind: Job
metadata:
  name: web-migrate
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: backup
`;

    it("adds bare Jobs after the workloads, leaving the terminal's list alone", () => {
        expect(workloadNames(spec)).toEqual(["web", "backup"]);
        expect(logWorkloadNames(spec)).toEqual(["web", "backup", "web-migrate"]);
    });

    it("gives a Job's pods to the Job, not a workload its name starts with", () => {
        const workloads = logWorkloadNames(spec);

        expect(workloadOf("web-migrate-x7k2p", workloads)).toBe("web-migrate");
        expect(workloadOf("web-7d9f8-abcde", workloads)).toBe("web");
    });

    it("reads a pod's workload label before its name", () => {
        const workloads = logWorkloadNames(spec);

        const pod = (name: string, labels?: Record<string, string>): Pod => ({
            metadata: { name, uid: name, labels },
            spec: { containers: [] },
            status: { conditions: [], containerStatuses: [] },
        });

        // `web-api` left the manifests, but its pods still say whose they are.
        expect(
            podWorkload(
                pod("web-api-7d9f8-abcde", { "clowder.run/workload": "web-api" }),
                workloads,
            ),
        ).toBe("web-api");
        expect(podWorkload(pod("web-api-7d9f8-abcde"), workloads)).toBe("web");
        expect(podWorkload(pod("web-migrate-x7k2p"), workloads)).toBe("web-migrate");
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
                uid: "web-1",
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

describe("describePod without values", () => {
    it("leaves out what may repeat an env value", () => {
        const failed = { reason: "Error", message: "bad URL hunter2", exitCode: 1 };

        const pod = {
            metadata: { name: "web-1", uid: "web-1", labels: { token: "hunter2" } },
            spec: { containers: [{ name: "web", image: "app:hunter2" }] },
            status: {
                phase: "Failed",
                message: "hunter2",
                conditions: [],
                containerStatuses: [
                    {
                        name: "web",
                        imageID: "app:hunter2",
                        state: { waiting: { reason: "CrashLoopBackOff", message: "hunter2" } },
                        lastState: { terminated: failed },
                    },
                ],
            },
        };

        expect(describePod(pod)).toContain("bad URL hunter2");
        const hidden = describePod(pod, false);
        expect(hidden).not.toContain("hunter2");
        expect(hidden).toContain("CrashLoopBackOff");
        expect(hidden).toContain("Exit Code:    1");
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

describe("renderComponents", () => {
    it("fills in the cluster's ID and password, and nothing else", () => {
        const rendered = renderComponents("cluster-1", "secret-password");
        const documents = YAML.parseAllDocuments(rendered).map((document) => document.toJSON());

        expect(rendered).not.toMatch(/\$\{(CUSTOMER_ID|GREPTIME_PASSWORD)\}/u);
        expect(documents.find((document) => document.kind === "Secret").stringData).toEqual({
            password: "secret-password",
            "user-provider": "static_user_provider:cmd:clowder=secret-password",
        });
        // Every namespaced object goes into clowder-system, which the user's ServiceAccount YAML creates.
        expect(
            new Set(
                documents.flatMap((document) =>
                    document.kind.startsWith("Cluster") ? [] : [document.metadata.namespace],
                ),
            ),
        ).toEqual(new Set(["clowder-system"]));
    });
});

describe("capabilityMissing", () => {
    const capabilities = {
        exec: false,
        volumes: true,
        gateways: false,
        ingress: false,
        observability: false,
        workloads: false,
    };

    it("passes a capability the cluster has", () => {
        expect(() => capabilityMissing(capabilities, "volumes")).not.toThrow();
    });

    it("names the permission and how to grant it", () => {
        expect(() => capabilityMissing(capabilities, "exec")).toThrow(
            expect.objectContaining({
                code: "PRECONDITION_FAILED",
                message:
                    "This needs permission to get pods/exec, create pods/exec. The cluster's page has the command that grants it.",
            }),
        );
    });

    it("asks for both the Gateway API and permission to list Gateways", () => {
        expect(() => capabilityMissing(capabilities, "gateways")).toThrow(
            "This needs the Gateway API and permission to get gateway.networking.k8s.io/gateways, list gateway.networking.k8s.io/gateways, get namespaces. The cluster's page has the command that grants it.",
        );
    });

    it("asks for both the monitoring components and the proxy permission", () => {
        expect(() => capabilityMissing(capabilities, "observability")).toThrow(
            "This needs Clowder's monitoring components running in clowder-system and permission to create services/proxy. The cluster's page has the command that grants it.",
        );
    });

    it("treats a cluster that hasn't been checked yet as missing it", () => {
        expect(() => capabilityMissing(null, "volumes")).toThrow(
            "This needs a default StorageClass and permission to list storage.k8s.io/storageclasses. The cluster's page has the command that grants it.",
        );
    });
});

describe("references in container env", () => {
    beforeEach(() => vi.stubEnv("APP_SECRET", "references-test-secret-at-least-32-bytes"));
    afterEach(() => vi.unstubAllEnvs());

    const DB = "11111111-2222-4333-8444-555555555555";
    const BUCKET = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const RESOURCE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const manifests = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      initContainers:
        - name: migrate
          image: migrate
          env:
            - name: DATABASE_URL
              value: "postgres://{{ ${DB}.USER }}:{{ ${DB}.PASSWORD }}@db:5432"
      containers:
        - name: web
          image: nginx
          env:
            - name: PLAIN
              value: hello
            - name: BUCKET
              value: "{{ ${BUCKET}.S3_BUCKET }}"
            - name: OWN_SECRET
              valueFrom:
                secretKeyRef:
                  name: mine
                  key: token
        - name: sidecar
          image: busybox
          env:
            - name: BUCKET
              value: "{{ ${BUCKET}.S3_BUCKET }}"
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: backup
spec:
  schedule: "@daily"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: backup
              image: busybox
              env:
                - name: PASSWORD
                  value: "{{ ${DB}.PASSWORD }}"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: alerts
data:
  rule: "{{ $labels.instance }} is down"
`;

    const resolved = {
        [`${DB}.USER`]: "app",
        [`${DB}.PASSWORD`]: "s3cret",
        [`${BUCKET}.S3_BUCKET`]: "files",
    };

    const objects = parseManifests(manifests);

    it("finds every env value holding one, init containers and CronJobs included", () => {
        expect(extractReferences(objects)).toEqual([
            {
                object: "Deployment/web",
                container: "migrate",
                key: "DATABASE_URL",
                text: `postgres://{{ ${DB}.USER }}:{{ ${DB}.PASSWORD }}@db:5432`,
            },
            {
                object: "Deployment/web",
                container: "web",
                key: "BUCKET",
                text: `{{ ${BUCKET}.S3_BUCKET }}`,
            },
            {
                object: "Deployment/web",
                container: "sidecar",
                key: "BUCKET",
                text: `{{ ${BUCKET}.S3_BUCKET }}`,
            },
            {
                object: "CronJob/backup",
                container: "backup",
                key: "PASSWORD",
                text: `{{ ${DB}.PASSWORD }}`,
            },
        ]);
    });

    it("moves resolved values into the resource's Secret and reads them from there", () => {
        const applied = applyReferences(objects, resolved, RESOURCE);
        const [secret, web, backup, alerts] = applied;
        const text = JSON.stringify([web, backup]);

        expect(secret).toMatchObject({
            kind: "Secret",
            metadata: { name: `clowder-refs-${RESOURCE}` },
        });

        const data = Object.values(v.parse(secretSchema, secret).data).map((value) =>
            Buffer.from(value, "base64").toString(),
        );

        expect(data).toEqual(["app", "s3cret", "files", "files", "s3cret"]);
        // Neither the values nor the references reach the workloads.
        expect(text).not.toContain("s3cret");
        expect(text).not.toContain("{{ ");

        const env = (object: KubernetesObject | undefined, container: number, init = false) =>
            v.parse(podSchema, object).spec.template.spec[init ? "initContainers" : "containers"][
                container
            ]!.env;

        // A value with more than a reference keeps its text, the references read from entries
        // before it, which Kubernetes expands.
        expect(env(web, 0, true)).toEqual([
            {
                name: "CLOWDER_REF_0",
                valueFrom: { secretKeyRef: { name: `clowder-refs-${RESOURCE}`, key: "ref-0" } },
            },
            {
                name: "CLOWDER_REF_1",
                valueFrom: { secretKeyRef: { name: `clowder-refs-${RESOURCE}`, key: "ref-1" } },
            },
            { name: "DATABASE_URL", value: "postgres://$(CLOWDER_REF_0):$(CLOWDER_REF_1)@db:5432" },
        ]);
        // Literal values and the user's own secretKeyRef stay as written.
        expect(env(web, 0)).toEqual([
            { name: "PLAIN", value: "hello" },
            {
                name: "BUCKET",
                valueFrom: { secretKeyRef: { name: `clowder-refs-${RESOURCE}`, key: "ref-2" } },
            },
            { name: "OWN_SECRET", valueFrom: { secretKeyRef: { name: "mine", key: "token" } } },
        ]);
        expect(JSON.stringify(backup)).toContain('"key":"ref-4"');
        expect(alerts).toEqual(objects[2]);
        // The input is never modified.
        expect(JSON.stringify(objects)).toContain(`{{ ${DB}.PASSWORD }}`);
    });

    it("resolves references beside empty fields, which Kubernetes takes as left out", () => {
        const [, web] = applyReferences(
            parseManifests(`apiVersion: v1
kind: Pod
metadata: { name: web, annotations: }
spec:
    initContainers:
    containers:
        - { name: empty, image: x, env: }
        - name: web
          image: x
          env:
              - { name: BLANK, value: }
              - { name: PASSWORD, value: "{{ ${DB}.PASSWORD }}" }
`),
            resolved,
            RESOURCE,
        );

        expect(JSON.stringify(web)).toContain("secretKeyRef");
    });

    it("keeps the container's own $(NAME) in a value that mixes it with a reference", () => {
        const [, web] = applyReferences(
            parseManifests(`${deployment}          env:
            - name: USER
              value: app
            - name: URL
              value: "postgres://$(USER):{{ ${DB}.PASSWORD }}@db"
`),
            resolved,
            RESOURCE,
        );

        expect(v.parse(podSchema, web).spec.template.spec.containers[0]!.env).toEqual([
            { name: "USER", value: "app" },
            {
                name: "CLOWDER_REF_0",
                valueFrom: { secretKeyRef: { name: `clowder-refs-${RESOURCE}`, key: "ref-0" } },
            },
            { name: "URL", value: "postgres://$(USER):$(CLOWDER_REF_0)@db" },
        ]);

        expect(() =>
            applyReferences(
                parseManifests(`${deployment}          env:
            - name: CLOWDER_REF_0
              value: mine
            - name: URL
              value: "postgres://{{ ${DB}.PASSWORD }}@db"
`),
                resolved,
                RESOURCE,
            ),
        ).toThrow("Container web defines CLOWDER_REF_0");
    });

    it("keeps a literal $ before a reference from escaping it", () => {
        const [, web] = applyReferences(
            parseManifests(`${deployment}          env:
            - name: ONE
              value: "\${{ ${DB}.PASSWORD }}"
            - name: TWO
              value: "$$\${{ ${DB}.PASSWORD }}"
`),
            resolved,
            RESOURCE,
        );

        const values = v
            .parse(podSchema, web)
            .spec.template.spec.containers[0]!.env?.flatMap((entry) =>
                entry.value ? [entry.value] : [],
            );

        // Kubernetes reduces `$$` to `$`, so both read as one or two dollars and then the password.
        expect(values).toEqual(["$$$(CLOWDER_REF_0)", "$$$$$(CLOWDER_REF_1)"]);
    });

    it("restarts pods when a resolved value changes", () => {
        const annotation = (applied: KubernetesObject[]) =>
            v.parse(podSchema, applied[1]).spec.template.metadata?.annotations?.[
                REFERENCES_ANNOTATION
            ];

        const before = annotation(applyReferences(objects, resolved, RESOURCE));

        expect(before).toMatch(/^[0-9a-f]{64}$/u);
        expect(annotation(applyReferences(objects, resolved, RESOURCE))).toBe(before);
        expect(
            annotation(
                applyReferences(objects, { ...resolved, [`${DB}.PASSWORD`]: "rotated" }, RESOURCE),
            ),
        ).not.toBe(before);

        // Keyed by APP_SECRET, so the values can't be guessed from it.
        vi.stubEnv("APP_SECRET", "another-references-secret-at-least-32-bytes");
        expect(annotation(applyReferences(objects, resolved, RESOURCE))).not.toBe(before);
    });

    it("adds no Secret without references", () => {
        const plain = parseManifests(deployment);

        expect(extractReferences(plain)).toEqual([]);
        expect(applyReferences(plain, {}, RESOURCE)).toEqual(plain);
    });

    it("refuses an unresolved reference and one outside an env value", () => {
        expect(() => applyReferences(objects, {}, RESOURCE)).toThrow(
            `Unresolved variable reference {{ ${DB}.USER }}.`,
        );
        expect(() =>
            applyReferences(
                parseManifests(`${deployment}---
apiVersion: v1
kind: ConfigMap
metadata:
  name: config
data:
  url: "{{ ${DB}.URL }}"
`),
                resolved,
                RESOURCE,
            ),
        ).toThrow(`{{ ${DB}.URL }} only works as the value of a container env entry`);
    });
});

describe("websocket exec frames", () => {
    it("puts the channel byte before the payload", () => {
        expect([...execFrame(0, "ls\n")]).toEqual([0, 108, 115, 10]);
        expect(new TextDecoder().decode(resizeFrame(120, 40).subarray(1))).toBe(
            '{"Width":120,"Height":40}',
        );
        expect(resizeFrame(120, 40)[0]).toBe(4);
    });

    it("reads the exit code from the channel 3 Status", () => {
        expect(execExitCode('{"metadata":{},"status":"Success"}')).toBe(0);
        expect(
            execExitCode(
                JSON.stringify({
                    status: "Failure",
                    reason: "NonZeroExitCode",
                    message: "command terminated with non-zero exit code",
                    details: { causes: [{ reason: "ExitCode", message: "3" }] },
                }),
            ),
        ).toBe(3);
        // The command never ran, so there's no exit code to report.
        expect(() =>
            execExitCode(
                JSON.stringify({
                    status: "Failure",
                    message: 'exec: "sh": executable file not found in $PATH',
                }),
            ),
        ).toThrow('exec: "sh": executable file not found');
    });

    it("closes a shell whose output piles up unread instead of holding it all", async () => {
        const close = vi.fn();
        const { output, handle } = shellOutput(close);
        // 64 KiB of `yes` output per frame, 16 MiB in all.
        const frame = new Uint8Array(64 * 1024).fill(121);

        for (let index = 0; index < 256; index++) handle(1, frame);

        expect(close).toHaveBeenCalledOnce();

        const text = Buffer.concat(await output.toArray()).toString();

        expect(text.length).toBeLessThanOrEqual(4 * 1024 * 1024 + 100);
        expect(text).toMatch(
            /The shell was closed: its output came faster than it could be shown\.\r\n$/u,
        );
    });

    it("says when an image has no shell, instead of the runtime's error", async () => {
        const { output, handle } = shellOutput(vi.fn());

        const status = JSON.stringify({
            status: "Failure",
            message:
                'OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH: unknown',
        });

        handle(3, new TextEncoder().encode(status));
        output.end();

        expect(Buffer.concat(await output.toArray()).toString()).toContain(
            "This image has no shell",
        );
    });

    it("keeps a shell open while its output is read", () => {
        const close = vi.fn();
        const { output, handle } = shellOutput(close);
        const frame = new Uint8Array(64 * 1024).fill(121);

        for (let index = 0; index < 256; index++) {
            handle(1, frame);
            output.read();
        }

        expect(close).not.toHaveBeenCalled();
        expect(output.writableEnded).toBe(false);
    });
});

describe("database manifests", () => {
    const template = readFileSync(
        resolve(import.meta.dirname, "../../templates/postgresql/versions/18/k8s.yaml"),
        "utf8",
    );

    it("finds the PostgreSQL template's StatefulSet", () => {
        expect(manifestDatabase(template)).toEqual({
            name: "postgres",
            selector: { "app.kubernetes.io/name": "postgres" },
            external: null,
        });
    });

    it("takes the external Service out again, leaving the rest", () => {
        const database = manifestDatabase(template)!;
        const spec = withExternalService(template, database, "resource-1", "LoadBalancer", 5432);

        expect(manifestDatabase(withoutExternalService(spec))?.external).toBeNull();
        expect(parseManifests(withoutExternalService(spec))).toEqual(parseManifests(template));
        expect(withoutExternalService(template)).toBe(template);
    });

    it("adds an external Service that selects only this resource's database pods", () => {
        const database = manifestDatabase(template)!;
        const spec = withExternalService(template, database, "resource-1", "NodePort", 5432);

        // The template's text and comments stay as they were.
        expect(spec.startsWith(template.trimEnd())).toBe(true);
        expect(manifestDatabase(spec)?.external).toBe("NodePort");
        expect(parseManifests(spec).at(-1)).toEqual({
            apiVersion: "v1",
            kind: "Service",
            metadata: { name: "postgres-external" },
            spec: {
                type: "NodePort",
                selector: {
                    "app.kubernetes.io/name": "postgres",
                    "clowder.run/resource": "resource-1",
                },
                ports: [{ name: "external", port: 5432, targetPort: 5432 }],
            },
        });

        // Another resource's database in the project carries the same app label, but not this id.
        const podLabels = (resourceId: string) =>
            v.parse(
                v.object({
                    spec: v.object({
                        template: v.object({
                            metadata: v.object({ labels: v.record(v.string(), v.string()) }),
                        }),
                    }),
                }),
                prepareObjects(parseManifests(template), "ns", resourceId).find(
                    (object) => object.kind === "StatefulSet",
                ),
            ).spec.template.metadata.labels;

        const selector = Object.entries(
            v.parse(
                v.object({ spec: v.object({ selector: v.record(v.string(), v.string()) }) }),
                parseManifests(spec).at(-1),
            ).spec.selector,
        );

        const selects = (labels: Record<string, string>) =>
            selector.every(([key, value]) => labels[key] === value);

        expect(selects(podLabels("resource-1"))).toBe(true);
        expect(selects(podLabels("resource-2"))).toBe(false);
    });
});

describe("Gateways", () => {
    type Listener = NonNullable<v.InferInput<typeof gatewaySchema>["spec"]["listeners"]>[number];

    type Selector = NonNullable<NonNullable<Listener["allowedRoutes"]>["namespaces"]>["selector"];

    const gateway = (listener: Partial<Listener>) =>
        v.parse(gatewaySchema, {
            metadata: { name: "public", namespace: "gateways" },
            spec: { listeners: [{ name: "http", protocol: "HTTP", port: 80, ...listener }] },
        });

    const labels = { "kubernetes.io/metadata.name": "clowder-p", team: "web" };

    const admitsRoutes = (...args: Parameters<typeof admittingListeners>) =>
        admittingListeners(...args).length > 0;

    it("returns only the listeners that take the namespace's routes", () => {
        const parsed = v.parse(gatewaySchema, {
            metadata: { name: "public", namespace: "gateways" },
            spec: {
                listeners: [
                    { name: "internal", protocol: "HTTP", port: 80, hostname: "*.internal" },
                    {
                        name: "public",
                        protocol: "HTTPS",
                        port: 443,
                        hostname: "*.example.com",
                        allowedRoutes: { namespaces: { from: "All" } },
                    },
                ],
            },
        });

        expect(
            admittingListeners(parsed, "clowder-p", labels).map((listener) => listener.name),
        ).toEqual(["public"]);
    });

    it("takes routes only from its own namespace unless a listener says otherwise", () => {
        expect(admitsRoutes(gateway({}), "clowder-p", labels)).toBe(false);
        expect(admitsRoutes(gateway({}), "gateways", labels)).toBe(true);
        expect(
            admitsRoutes(
                gateway({ allowedRoutes: { namespaces: { from: "All" } } }),
                "clowder-p",
                labels,
            ),
        ).toBe(true);
    });

    it("matches a namespace selector against the namespace's labels", () => {
        const selected = (selector: Selector) =>
            admitsRoutes(
                gateway({ allowedRoutes: { namespaces: { from: "Selector", selector } } }),
                "clowder-p",
                labels,
            );

        expect(selected({ matchLabels: { team: "web" } })).toBe(true);
        expect(selected({ matchLabels: { team: "api" } })).toBe(false);
        expect(
            selected({
                matchExpressions: [{ key: "team", operator: "In", values: ["web", "api"] }],
            }),
        ).toBe(true);
        expect(selected({ matchExpressions: [{ key: "team", operator: "DoesNotExist" }] })).toBe(
            false,
        );
    });

    it("takes HTTPRoutes only on HTTP and HTTPS listeners, or ones that list them", () => {
        const all = { namespaces: { from: "All" } };

        expect(admitsRoutes(gateway({ protocol: "TCP", allowedRoutes: all }), "x", {})).toBe(false);
        expect(admitsRoutes(gateway({ protocol: "HTTPS", allowedRoutes: all }), "x", {})).toBe(
            true,
        );
        expect(
            admitsRoutes(
                gateway({ allowedRoutes: { ...all, kinds: [{ kind: "GRPCRoute" }] } }),
                "x",
                {},
            ),
        ).toBe(false);
    });

    const route = (parents: object[]) =>
        v.parse(routeSchema, {
            metadata: { name: "web", namespace: "clowder-p", generation: 2 },
            spec: { parentRefs: [{ name: "public", namespace: "gateways" }, { name: "local" }] },
            status: { parents },
        });

    const accepted = (name: string, namespace?: string, generation = 2) => ({
        parentRef: { name, namespace },
        conditions: [
            { type: "Accepted", status: "True", observedGeneration: generation },
            { type: "ResolvedRefs", status: "True", observedGeneration: generation },
        ],
    });

    it("waits for a report on the route's current generation from every parent", () => {
        expect(routeState(route([]))).toEqual({
            name: "web",
            problems: [],
            waiting: ["gateways/public", "clowder-p/local"],
        });
        expect(
            routeState(route([accepted("public", "gateways", 1), accepted("local")])).waiting,
        ).toEqual(["gateways/public"]);
    });

    it("only reads conditions on the route's current generation", () => {
        const parent = (...conditions: object[]) => ({
            parentRef: { name: "public", namespace: "gateways" },
            conditions,
        });

        // Accepted now, but the False backends report is from before the last edit.
        expect(
            routeState(
                route([
                    accepted("local"),
                    parent(
                        { type: "Accepted", status: "True", observedGeneration: 2 },
                        {
                            type: "ResolvedRefs",
                            status: "False",
                            reason: "BackendNotFound",
                            observedGeneration: 1,
                        },
                    ),
                ]),
            ),
        ).toEqual({ name: "web", problems: [], waiting: ["gateways/public"] });

        // A controller that never sets ResolvedRefs is done once it accepted the route.
        expect(
            routeState(
                route([
                    accepted("local"),
                    parent({ type: "Accepted", status: "True", observedGeneration: 2 }),
                ]),
            ),
        ).toEqual({ name: "web", problems: [], waiting: [] });

        // A stale rejection doesn't count, and the current backends report alone isn't enough.
        expect(
            routeState(
                route([
                    accepted("local"),
                    parent(
                        { type: "Accepted", status: "False", observedGeneration: 1 },
                        { type: "ResolvedRefs", status: "True", observedGeneration: 2 },
                    ),
                ]),
            ),
        ).toEqual({ name: "web", problems: [], waiting: ["gateways/public"] });

        // A current rejection is final, whatever the backends.
        expect(
            routeState(
                route([
                    accepted("local"),
                    parent({
                        type: "Accepted",
                        status: "False",
                        reason: "NotAllowedByListeners",
                        observedGeneration: 2,
                    }),
                ]),
            ),
        ).toEqual({
            name: "web",
            problems: ["isn't accepted by gateways/public: NotAllowedByListeners"],
            waiting: [],
        });
    });

    it("reports a parent that rejected the route or can't resolve its backends", () => {
        const state = routeState(
            route([
                accepted("local"),
                {
                    parentRef: { name: "public", namespace: "gateways" },
                    conditions: [
                        {
                            type: "Accepted",
                            status: "False",
                            reason: "NotAllowedByListeners",
                            observedGeneration: 2,
                        },
                        {
                            type: "ResolvedRefs",
                            status: "False",
                            reason: "BackendNotFound",
                            message: "Service clowder-p/web not found",
                            observedGeneration: 2,
                        },
                    ],
                },
            ]),
        );

        expect(state).toEqual({
            name: "web",
            problems: [
                "isn't accepted by gateways/public: NotAllowedByListeners",
                "has backends that don't resolve on gateways/public: Service clowder-p/web not found",
            ],
            waiting: [],
        });
    });
});

describe("Ingresses", () => {
    it("marks the IngressClass Ingresses without a class get", () => {
        const info = (annotations: Record<string, string>) =>
            ingressClassInfo(
                v.parse(ingressClassSchema, {
                    metadata: { name: "traefik", annotations },
                    spec: { controller: "traefik.io/ingress-controller" },
                }),
            );

        expect(info({ "ingressclass.kubernetes.io/is-default-class": "true" })).toEqual({
            name: "traefik",
            controller: "traefik.io/ingress-controller",
            isDefault: true,
        });
        expect(info({}).isDefault).toBe(false);
        expect(info({ "ingressclass.kubernetes.io/is-default-class": "false" }).isDefault).toBe(
            false,
        );
    });

    it("reads the hosts and the address the controller published", () => {
        const state = (
            loadBalancer: { ingress: { ip?: string; hostname?: string }[] } | undefined,
        ) =>
            ingressState(
                v.parse(ingressSchema, {
                    metadata: { name: "web" },
                    spec: { rules: [{ host: "web.example.com" }, {}] },
                    status: { loadBalancer },
                }),
            );

        expect(state(undefined)).toEqual({
            name: "web",
            hostnames: ["web.example.com"],
            address: null,
        });
        expect(state({ ingress: [{ ip: "203.0.113.10" }, { ip: "203.0.113.11" }] }).address).toBe(
            "203.0.113.10",
        );
        expect(state({ ingress: [{ hostname: "lb.example.net" }] }).address).toBe("lb.example.net");
    });

    it("asks for an Ingress controller and permission to list IngressClasses", () => {
        expect(() => capabilityMissing(null, "ingress")).toThrow(
            "This needs an Ingress controller with an IngressClass and permission to list networking.k8s.io/ingressclasses. The cluster's page has the command that grants it.",
        );
    });
});

describe("manifest security and null YAML labels", () => {
    it("accepts hyphenated custom API version names", () => {
        const [object] = parseManifests(
            `apiVersion: example.com/v1-beta1\nkind: Widget\nmetadata:\n  name: app\n`,
        );

        expect(object?.apiVersion).toBe("example.com/v1-beta1");
    });

    it("preserves an existing pre-upgrade Job's unlabelled pod template on redeploy", async () => {
        const [job] = prepareObjects(
            parseManifests(`
apiVersion: batch/v1
kind: Job
metadata:
  name: migrate
spec:
  template:
    metadata:
      labels: null
    spec:
      containers:
        - name: run
          image: busybox
`),
            "app",
            "res-1",
        );

        const jobType = {
            apiVersion: "batch/v1",
            kind: "Job",
            plural: "jobs",
            namespaced: true,
        };

        const client: KubernetesClient = {
            request: () => Promise.reject(new Error("not used")),
            websocket: () => {
                throw new Error("not used");
            },
            send: () => Promise.reject(new Error("not used")),
            json: async (schema) =>
                v.parse(schema, {
                    spec: { template: { metadata: { labels: { "job-name": "migrate" } } } },
                }),
        };

        const kept = v.parse(
            v.object({
                spec: v.object({
                    template: v.object({
                        metadata: v.object({
                            labels: v.optional(v.record(v.string(), v.string())),
                        }),
                    }),
                }),
            }),
            await keepJobTemplate(client, jobType, job!),
        );

        expect(kept.spec.template.metadata.labels).toBeUndefined();
    });

    it("rejects apiVersion values that could traverse API paths or carry queries", () => {
        for (const bad of [
            "v1/../../api/v1/namespaces/clowder-system/secrets",
            "apps/v1?watch=1",
            "apps/v1#frag",
            "a/b/v1",
            "Apps/v1",
        ]) {
            expect(() =>
                parseManifests(`apiVersion: "${bad}"\nkind: ConfigMap\nmetadata:\n  name: app\n`),
            ).toThrow(ManifestError);
        }
    });

    it("rejects metadata.name values with path separators, queries or traversal segments", () => {
        for (const bad of [".", "..", "../secret", "foo/bar", "foo?bar=1", "foo#bar", "foo bar"]) {
            expect(() =>
                parseManifests(`apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: "${bad}"\n`),
            ).toThrow(ManifestError);
        }
    });

    it("labels objects, Job pods and StatefulSet claim templates even when YAML labels are null", () => {
        const objects = parseManifests(`
apiVersion: batch/v1
kind: Job
metadata:
  name: migrate
  labels: null
spec:
  template:
    metadata:
      labels: null
    spec:
      containers:
        - name: run
          image: busybox
---
apiVersion: apps/v1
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
      containers:
        - name: pg
          image: postgres:16
  volumeClaimTemplates:
    - metadata:
        name: data
        labels: null
      spec:
        accessModes: [ReadWriteOnce]
`);

        const prepared = prepareObjects(objects, "app", "res-1");

        const job = v.parse(
            v.object({
                metadata: v.object({ labels: v.record(v.string(), v.string()) }),
                spec: v.object({
                    template: v.object({
                        metadata: v.object({ labels: v.record(v.string(), v.string()) }),
                    }),
                }),
            }),
            prepared[0],
        );

        const sts = v.parse(
            v.object({
                spec: v.object({
                    volumeClaimTemplates: v.array(
                        v.object({
                            metadata: v.object({ labels: v.record(v.string(), v.string()) }),
                        }),
                    ),
                }),
            }),
            prepared[1],
        );

        expect(job.metadata.labels[RESOURCE_LABEL]).toBe("res-1");
        expect(job.spec.template.metadata.labels[RESOURCE_LABEL]).toBe("res-1");
        expect(sts.spec.volumeClaimTemplates[0]!.metadata.labels[RESOURCE_LABEL]).toBe("res-1");
    });

    it("still refuses StatefulSet retention policy Delete when claim template labels are null", () => {
        const objects = parseManifests(`
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
spec:
  serviceName: db
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Delete
  selector:
    matchLabels:
      app: db
  template:
    metadata:
      labels:
        app: db
    spec:
      containers:
        - name: pg
          image: postgres:16
  volumeClaimTemplates:
    - metadata:
        name: data
        labels: null
      spec:
        accessModes: [ReadWriteOnce]
`);

        expect(() => prepareObjects(objects, "app", "res-1")).toThrow(ManifestError);
    });
});
