import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as Test from "@alchemy.run/test/Vitest";
import * as Clowder from "@clowder-run/alchemy";
import { deployments, projects } from "@clowder/db/schema/index";
import * as runtime from "@clowder/workflows/runtime";
import { call } from "@orpc/server";
import { K3sContainer, type StartedK3sContainer } from "@testcontainers/k3s";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, expect, vi } from "vite-plus/test";
import YAML from "yaml";
import type { Context } from "../../packages/api/src/context";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { projectNamespace } from "../../packages/kubernetes/src/manifests";
import { deployResource } from "../../packages/workflows/src/deploy-resource";
import { serveClowderApi } from "../clowder-api";

/*
 * The Alchemy provider against a real k3s cluster: projects and manifests resources made
 * through /api/v1, deployed by the real DeployResource job as soon as the API queues it.
 */

let k3s: StartedK3sContainer;

let api: Awaited<ReturnType<typeof serveClowderApi>>;

let clusterId: string;

async function kubectl(...args: string[]) {
    const { output, exitCode } = await k3s.exec(["kubectl", ...args]);

    if (exitCode !== 0) throw new Error(`kubectl ${args.join(" ")}: ${output}`);

    return output.trim();
}

beforeAll(async () => {
    vi.stubEnv("APP_SECRET", "a-secure-test-encryption-key-32-characters");

    k3s = await new K3sContainer("rancher/k3s:v1.31.2-k3s1")
        .withCommand([
            "server",
            "--disable=traefik",
            // A nearly full host disk would taint the node with disk pressure mid-run.
            "--kubelet-arg=eviction-hard=imagefs.available<1%,nodefs.available<1%",
        ])
        .start();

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

    api = await serveClowderApi("alchemy_k3s");

    // Like the worker: run the job, and end a failed attempt the way its failure hook does.
    vi.spyOn(runtime, "queueResourceDeployment").mockImplementation(async (deploymentId) => {
        void deployResource(
            api.db,
            deploymentId,
            AbortSignal.timeout(150_000),
            async () => {},
        ).catch(() =>
            api.db
                .update(deployments)
                .set({ status: "failed", finishedAt: new Date() })
                .where(eq(deployments.id, deploymentId)),
        );
    });

    const { cluster } = YAML.parse(k3s.getKubeConfig()).clusters[0];

    // SAFETY: adding a cluster reads only the session's user and active organization.
    const context = {
        db: api.db,
        session: { user: { id: "owner" }, session: { activeOrganizationId: api.organizationId } },
    } as Context;

    ({ id: clusterId } = await call(
        clusterRouter.createKubernetesCluster,
        {
            name: "k3s",
            server: cluster.server,
            token: Buffer.from(token, "base64").toString(),
            certificate: Buffer.from(cluster["certificate-authority-data"], "base64").toString(),
        },
        { context },
    ));
}, 240_000);

afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await api?.stop();
    await k3s?.stop();
});

const { test } = Test.make({ providers: Clowder.providers() });

const deployment = (env: string, image = "busybox:1.37") => `apiVersion: apps/v1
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
      terminationGracePeriodSeconds: 0
      containers:
        - name: main
          image: ${image}
          command: ["sh", "-c", "sleep 3600"]
          env:
            - name: GREETING
              value: ${env}
`;

const app = (spec: string, variables?: Record<string, string>) =>
    Effect.gen(function* () {
        const project = yield* Clowder.Project("app", { name: "App", clusterId });

        const web = yield* Clowder.Resource("web", {
            projectId: project.projectId,
            name: "web",
            spec,
            variables,
        });

        return { project, web };
    });

const greeting = (projectId: string) =>
    Effect.promise(() =>
        kubectl(
            "-n",
            projectNamespace(projectId),
            "get",
            "deployment",
            "web",
            "-o",
            "jsonpath={.spec.template.spec.containers[0].env[0].value}",
        ),
    );

test.provider(
    "deploys manifests to the cluster, rolls out a change, and removes them on destroy",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app(deployment("hello")));
            const namespace = projectNamespace(created.project.projectId);

            expect(created.web).toMatchObject({
                type: "manifests",
                deploymentId: expect.any(String),
            });
            expect(yield* greeting(created.project.projectId)).toBe("hello");
            // The apply returned only once the rollout was available.
            expect(
                yield* Effect.promise(() =>
                    kubectl(
                        "-n",
                        namespace,
                        "get",
                        "deployment",
                        "web",
                        "-o",
                        "jsonpath={.status.availableReplicas}",
                    ),
                ),
            ).toBe("1");

            const updated = yield* stack.deploy(app(deployment("bye")));

            expect(updated.web.resourceId).toBe(created.web.resourceId);
            expect(updated.web.deploymentId).not.toBe(created.web.deploymentId);
            expect(yield* greeting(created.project.projectId)).toBe("bye");

            yield* stack.destroy();

            expect(
                yield* Effect.promise(() =>
                    kubectl("-n", namespace, "get", "deployments", "-o", "name"),
                ),
            ).toBe("");
            expect(
                yield* Effect.promise(() =>
                    api.db
                        .select()
                        .from(projects)
                        .where(eq(projects.id, created.project.projectId)),
                ),
            ).toEqual([]);
        }),
    { timeout: 240_000 },
);

test.provider(
    "manifests resources take no Variables, so the apply fails before anything is created",
    (stack) =>
        Effect.gen(function* () {
            const error = yield* stack
                .deploy(app(deployment("hello"), { GREETING: "x" }))
                .pipe(Effect.flip);

            expect(String(error)).toContain("Manifests resources have no Variables.");

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "a rollout that never becomes ready fails the apply and is removed, and the fixed manifest deploys",
    (stack) =>
        Effect.gen(function* () {
            const error = yield* stack
                .deploy(app(deployment("hello", "clowder.invalid/missing:never")))
                .pipe(Effect.flip);

            expect(String(error)).toContain("failed");

            // The failed first create was removed from the cluster and from Clowder.
            const project = yield* Effect.promise(() =>
                api.db.select().from(projects).where(eq(projects.clusterId, clusterId)),
            );

            expect(project).toHaveLength(1);
            expect(
                yield* Effect.promise(() =>
                    kubectl(
                        "-n",
                        projectNamespace(project[0]!.id),
                        "get",
                        "deployments",
                        "-o",
                        "name",
                    ),
                ),
            ).toBe("");

            const fixed = yield* stack.deploy(app(deployment("hello")));

            expect(yield* greeting(fixed.project.projectId)).toBe("hello");

            yield* stack.destroy();
        }),
    { timeout: 300_000 },
);
