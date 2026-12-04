import * as v from "valibot";
import { describe, expect, it } from "vite-plus/test";
import type { KubernetesClient } from "../../packages/kubernetes/src/client";
import { parseManifests } from "../../packages/kubernetes/src/manifests";
import type { Pod } from "../../packages/kubernetes/src/pods";
import { podContainers, runtimeContainers } from "../../packages/kubernetes/src/runtime";
import {
    allExited,
    containerInfo,
    replicaHealth,
} from "../../apps/web/src/lib/resources/container-info";

describe("containerInfo", () => {
    it("preserves full names and separates health from runtime status", () => {
        expect(
            containerInfo({
                Id: "container-id",
                Name: "/project-resource-service-123456789",
                Config: { Image: "registry.example.com/team/app:latest" },
                Image: "sha256:digest",
                State: { Status: "running", Health: { Status: "unhealthy" } },
            }),
        ).toEqual({
            id: "container-id",
            name: "project-resource-service-123456789",
            image: "registry.example.com/team/app:latest",
            status: "running",
            health: "unhealthy",
            healthVariant: "error",
        });
    });

    it("handles missing and malformed inspection fields", () => {
        expect(containerInfo({ Name: 42, State: null, Config: [] })).toEqual({
            id: undefined,
            name: "Unnamed container",
            image: "Unknown image",
            status: "unknown",
            health: "Unknown",
            healthVariant: "secondary",
        });
        expect(containerInfo({ Id: "full-container-id", Image: "sha256:digest" })).toMatchObject({
            name: "full-container-id",
            image: "sha256:digest",
        });
        expect(
            containerInfo({
                Name: " /kept ",
                Config: { Image: " " },
                Image: "fallback-image",
                State: { Status: "running", Health: [] },
            }),
        ).toMatchObject({
            name: " /kept ",
            image: "fallback-image",
            status: "running",
            health: "Unknown",
        });
    });

    it("preserves full IDs and rejects malformed IDs", () => {
        const id = "abcdef0123456789abcdef0123456789";
        expect(containerInfo({ Id: id }).id).toBe(id);

        for (const Id of [undefined, null, 42, [], {}, "", "   "]) {
            expect(containerInfo({ Id }).id).toBeUndefined();
        }
    });

    it.each([
        ["healthy", "success"],
        ["starting", "warning"],
        ["none", "secondary"],
    ])("maps %s health to %s", (health, variant) => {
        expect(
            containerInfo({ State: { Status: "exited", Health: { Status: health } } }),
        ).toMatchObject({
            status: "exited",
            health,
            healthVariant: variant,
        });
    });
});

describe("Kubernetes containers", () => {
    const resourceId = "resource-1";
    const labels = { "clowder.run/resource": resourceId };

    const pod = (name: string, status: Pod["status"]): Pod => ({
        metadata: { name, labels },
        spec: { nodeName: "node-1", containers: [{ name: "main", image: "nginx:1.27" }] },
        status,
    });

    const crashing = pod("web-7d9f-abc12", {
        phase: "Running",
        conditions: [],
        containerStatuses: [
            {
                name: "main",
                ready: false,
                restartCount: 3,
                state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 10s" } },
            },
        ],
    });

    it("reads a pod's containers like Uncloud's, with the reason one is unhealthy", () => {
        const [container] = podContainers(crashing, "web");

        expect(container).toMatchObject({ machineName: "node-1", service: "web" });
        expect(containerInfo(container!.container)).toMatchObject({
            name: "web-7d9f-abc12",
            image: "nginx:1.27",
            status: "restarting",
            health: "unhealthy",
            error: "web-7d9f-abc12: CrashLoopBackOff (back-off 10s)",
        });

        const [healthy] = podContainers(
            pod("web-7d9f-def34", {
                phase: "Running",
                conditions: [],
                containerStatuses: [{ name: "main", ready: true, state: { running: {} } }],
            }),
            "web",
        );

        expect(containerInfo(healthy!.container)).toMatchObject({
            status: "running",
            health: "healthy",
            error: undefined,
        });

        // A container still being created isn't unhealthy yet.
        const [starting] = podContainers(
            pod("web-7d9f-ghi56", {
                phase: "Pending",
                conditions: [],
                containerStatuses: [
                    { name: "main", state: { waiting: { reason: "ContainerCreating" } } },
                ],
            }),
            "web",
        );

        expect(containerInfo(starting!.container)).toMatchObject({
            status: "created",
            health: "starting",
        });
    });

    it("reads a crashing init container as unhealthy, not as a pod still starting", () => {
        const initializing = (state: NonNullable<Pod["status"]["initContainerStatuses"]>[number]) =>
            podContainers(
                pod("web-7d9f-jkl78", {
                    phase: "Pending",
                    conditions: [],
                    initContainerStatuses: [state],
                    containerStatuses: [
                        { name: "main", state: { waiting: { reason: "PodInitializing" } } },
                    ],
                }),
                "web",
            ).map(({ container }) => containerInfo(container));

        expect(
            initializing({
                name: "migrate",
                restartCount: 2,
                state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 20s" } },
            }),
        ).toMatchObject([
            {
                status: "created",
                health: "unhealthy",
                error: "web-7d9f-jkl78: CrashLoopBackOff (back-off 20s); web-7d9f-jkl78: PodInitializing",
            },
        ]);
        expect(
            initializing({
                name: "migrate",
                state: { terminated: { reason: "Error", exitCode: 1 } },
            }),
        ).toMatchObject([{ health: "unhealthy", error: expect.stringContaining(": Error;") }]);

        // Running, or done, is how init containers normally go.
        for (const state of [{ running: {} }, { terminated: { reason: "Completed", exitCode: 0 } }])
            expect(initializing({ name: "migrate", state })).toMatchObject([
                { health: "starting", error: undefined },
            ]);
    });

    it("leaves out finished and terminating pods", () => {
        expect(
            podContainers(
                pod("backup-1-x", { phase: "Succeeded", conditions: [], containerStatuses: [] }),
                "backup",
            ),
        ).toEqual([]);
        expect(
            podContainers(
                {
                    ...crashing,
                    metadata: { ...crashing.metadata, deletionTimestamp: "2026-12-02T00:00:00Z" },
                },
                "web",
            ),
        ).toEqual([]);
    });

    it("shows stopped workloads as exited and an idle CronJob as scheduled", async () => {
        const workload = (name: string, spec: { replicas?: number; suspend?: boolean }) => ({
            metadata: { name, labels },
            spec,
        });

        const lists = new Map(
            Object.entries({
                pods: [crashing],
                deployments: [workload("web", { replicas: 0 }), workload("api", { replicas: 2 })],
                statefulsets: [workload("db", { replicas: 0 })],
                cronjobs: [workload("backup", {})],
            }),
        );

        // Answers each list call from `lists`, by the kind its path names.
        const client: KubernetesClient = {
            request: () => Promise.reject(new Error("not used")),
            websocket: () => {
                throw new Error("not used");
            },
            send: () => Promise.reject(new Error("not used")),
            json: async (schema, _method, path) => {
                const plural = /\/(\w+)\?/u.exec(path)?.[1] ?? "";

                return v.parse(schema, { items: lists.get(plural) ?? [] });
            },
        };

        const objects = parseManifests(
            ["web", "api"]
                .map(
                    (name) => `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: ${name}\n`,
                )
                .join("---\n"),
        );

        const containers =
            (await runtimeContainers(client, "clowder-p", [{ id: resourceId, objects }])).get(
                resourceId,
            ) ?? [];

        expect(
            containers.map(({ service, container }) => [service, containerInfo(container).status]),
        ).toEqual([
            // The crashing `web` pod is left out: its Deployment was just stopped.
            ["web", "exited"],
            ["db", "exited"],
            ["backup", "running"],
        ]);
        expect(containerInfo(containers[2]!.container).health).toBe("scheduled");
        expect(allExited(containers)).toBe(false);
        expect(allExited(containers.slice(0, 2))).toBe(true);
        expect(containers.every((item) => item.stopBlocked === undefined)).toBe(true);

        // Nothing of a resource without workloads can be offline, so it's left out.
        const config = parseManifests(
            "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n",
        );

        expect(
            (
                await runtimeContainers(client, "clowder-p", [{ id: resourceId, objects: config }])
            ).has(resourceId),
        ).toBe(false);

        // A DaemonSet can't be stopped, so every container of its resource says why.
        const [blocked] =
            (
                await runtimeContainers(client, "clowder-p", [
                    {
                        id: resourceId,
                        objects: parseManifests(
                            "apiVersion: apps/v1\nkind: DaemonSet\nmetadata:\n  name: agent\n",
                        ),
                    },
                ])
            ).get(resourceId) ?? [];

        expect(blocked?.stopBlocked).toBe(
            "DaemonSet/agent runs on every node and can't be stopped.",
        );
    });

    it("shows a suspended CronJob's running Job until it finishes", async () => {
        const running = pod("backup-29000000-x1", {
            phase: "Running",
            conditions: [],
            containerStatuses: [{ name: "main", ready: true, state: { running: {} } }],
        });

        const containers = async (pods: Pod[]) => {
            const lists = new Map(
                Object.entries({
                    pods,
                    cronjobs: [{ metadata: { name: "backup", labels }, spec: { suspend: true } }],
                }),
            );

            const client: KubernetesClient = {
                request: () => Promise.reject(new Error("not used")),
                websocket: () => {
                    throw new Error("not used");
                },
                send: () => Promise.reject(new Error("not used")),
                json: async (schema, _method, path) => {
                    const plural = /\/(\w+)\?/u.exec(path)?.[1] ?? "";

                    return v.parse(schema, { items: lists.get(plural) ?? [] });
                },
            };

            const objects = parseManifests(
                "apiVersion: batch/v1\nkind: CronJob\nmetadata:\n  name: backup\n",
            );

            return (
                (await runtimeContainers(client, "clowder-p", [{ id: resourceId, objects }])).get(
                    resourceId,
                ) ?? []
            ).map(({ service, container }) => [service, containerInfo(container).status]);
        };

        // Suspending doesn't stop a Job already running, so the resource reads running.
        expect(await containers([running])).toEqual([["backup", "running"]]);
        expect(await containers([])).toEqual([["backup", "exited"]]);
    });
});

describe("replicaHealth", () => {
    it("puts failing replicas first, then starting, then running", () => {
        const replica = (Name: string, Status: string, Health?: string) => ({
            machineId: "m1",
            machineName: "machine-1",
            container: { Name, State: { Status, Health: Health ? { Status: Health } : undefined } },
        });

        expect(
            replicaHealth([
                replica("/web-1", "running", "healthy"),
                replica("/web-2", "running", "starting"),
                replica("/web-3", "running", "unhealthy"),
                replica("/web-4", "exited"),
            ]),
        ).toEqual([
            { name: "web-3", state: "unhealthy", tone: "error" },
            { name: "web-4", state: "exited", tone: "error" },
            { name: "web-2", state: "starting", tone: "warning" },
            { name: "web-1", state: "running", tone: "success" },
        ]);
    });
});
