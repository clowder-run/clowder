import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { deployments, resourceDeploymentInputs, resources } from "@clowder/db/schema/index";
import type { StartedK3sContainer } from "@testcontainers/k3s";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ApiKeyContext, Context } from "../../packages/api/src/context";
import { publicRouter } from "../../packages/api/src/public-api";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { environmentsRouter } from "../../packages/api/src/routers/environments";
import { projectsRouter } from "../../packages/api/src/routers/projects";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { deployResource } from "../../packages/workflows/src/deploy-resource";
import { insertUserWithOrganization } from "../users";
import { limitServiceAccount } from "../../apps/web/src/lib/kubernetes-connect";
import { checkCluster } from "../../packages/kubernetes/src/check";
import {
    KubernetesApiError,
    kubernetesClient,
    type KubernetesClient,
    type KubernetesCredentials,
} from "../../packages/kubernetes/src/client";
import { manifestVolumes } from "../../packages/kubernetes/src/documents";
import { parseManifests } from "../../packages/kubernetes/src/manifests";
import { manifestServices } from "../../packages/kubernetes/src/services";
import {
    importedContainers,
    listClusterWorkloads,
    workloadSnapshot,
} from "../../packages/kubernetes/src/workloads";
import { startK3s } from "../k3s";

let k3s: StartedK3sContainer;

let kubectl: (...args: string[]) => Promise<string>;

let credentials: KubernetesCredentials;

let client: KubernetesClient;

const shop = `shop-${randomUUID().slice(0, 8)}`;

// A workload Clowder didn't deploy, carrying everything a snapshot must leave out: an annotation,
// arguments, an environment value and a Secret volume.
const foreign = `
apiVersion: v1
kind: Namespace
metadata: { name: ${shop} }
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: uploads, namespace: ${shop} }
spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }
---
apiVersion: v1
kind: Secret
metadata: { name: web-secrets, namespace: ${shop} }
stringData: { token: secret-token-value }
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: ${shop}
  annotations: { note: annotation-value }
spec:
  replicas: 1
  selector: { matchLabels: { app: web } }
  template:
    metadata: { labels: { app: web } }
    spec:
      containers:
        - name: web
          image: traefik/whoami:v1.10
          args: ["--port", "80", "--name", "args-value"]
          env: [{ name: API_KEY, value: env-value }]
          ports: [{ containerPort: 80 }]
          volumeMounts:
            - { name: uploads, mountPath: /uploads }
            - { name: secrets, mountPath: /secrets }
      volumes:
        - { name: uploads, persistentVolumeClaim: { claimName: uploads } }
        - { name: secrets, secret: { secretName: web-secrets } }
---
apiVersion: v1
kind: Service
metadata: { name: web, namespace: ${shop} }
spec: { selector: { app: web }, ports: [{ port: 80, targetPort: 80 }] }
---
apiVersion: v1
kind: Service
metadata: { name: other, namespace: ${shop} }
spec: { selector: { app: other }, ports: [{ port: 80 }] }
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: { name: web, namespace: ${shop} }
spec:
  rules:
    - host: shop.example.com
      http:
        paths:
          - { path: /, pathType: Prefix, backend: { service: { name: web, port: { number: 80 } } } }
---
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: cache, namespace: ${shop} }
spec:
  serviceName: cache
  selector: { matchLabels: { app: cache } }
  template:
    metadata: { labels: { app: cache } }
    spec:
      containers:
        - name: cache
          image: "busybox:1.37"
          command: [sh, -c, "sleep 3600"]
          env: [{ name: CACHE_PASSWORD, value: cache-secret-value }]
          volumeMounts: [{ name: data, mountPath: /data }]
  volumeClaimTemplates:
    - metadata: { name: data }
      spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }
---
apiVersion: batch/v1
kind: CronJob
metadata: { name: report, namespace: ${shop} }
spec:
  schedule: "0 3 * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: Never
          containers: [{ name: report, image: "busybox:1.37", command: [sh, -c, "true"] }]
---
apiVersion: batch/v1
kind: CronJob
metadata: { name: nightly, namespace: ${shop} }
spec:
  schedule: "0 3 * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: Never
          containers: [{ name: nightly, image: "busybox:1.37", command: [sh, -c, "sleep 600"] }]
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: api, namespace: ${shop} }
spec:
  replicas: 1
  selector:
    matchExpressions:
      - { key: app, operator: In, values: [api] }
      - { key: track, operator: NotIn, values: [canary] }
  template:
    metadata: { labels: { app: api } }
    spec:
      containers: [{ name: api, image: "busybox:1.37", command: [sh, -c, "sleep 3600"] }]
---
apiVersion: v1
kind: Pod
metadata: { name: api-canary, namespace: ${shop}, labels: { app: api, track: canary } }
spec:
  containers: [{ name: api, image: "busybox:1.37", command: [sh, -c, "sleep 3600"] }]
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: deployed-by-clowder
  namespace: ${shop}
  labels: { clowder.run/resource: 00000000-0000-0000-0000-000000000000 }
spec:
  replicas: 0
  selector: { matchLabels: { app: deployed } }
  template:
    metadata: { labels: { app: deployed } }
    spec: { containers: [{ name: deployed, image: "busybox:1.37" }] }
`;

const shipped = (file: string) =>
    readFile(resolve(import.meta.dirname, "../../packages/kubernetes/src", file), "utf8");

// Beside the cluster-wide ServiceAccount the other tests use, like `cluster.test.ts` does.
async function applyBeside(yaml: string) {
    await k3s.copyContentToContainer([
        {
            content: yaml
                .replaceAll("clowder-system", "scoped-system")
                .replaceAll("clowder-cluster-workloads", "clowder-cluster-workloads-scoped")
                .replace(/(kind: ClusterRole\n(?:metadata:\n)? +name: clowder)\n/gu, "$1-scoped\n"),
            target: "/tmp/scoped.yaml",
        },
    ]);
    await kubectl("apply", "-f", "/tmp/scoped.yaml");
}

type Route = {
    metadata: { name: string; namespace: string };
    spec: { hostnames: string[]; rules: { backendRefs: Record<string, string | number>[] }[] };
};

/** An HTTPRoute in the shop's namespace that sends to `backend`. */
function route(name: string, backend: Record<string, string>): Route {
    return {
        metadata: { name, namespace: shop },
        spec: {
            hostnames: [`${name}.example.com`],
            rules: [{ backendRefs: [{ ...backend, port: 80 }] }],
        },
    };
}

/** This test's client, except that the API server refuses every read whose path has `fragment`. */
function forbidding(fragment: string): KubernetesClient {
    return {
        ...client,
        async json(schema, method, path, options) {
            if (path.includes(fragment))
                throw new KubernetesApiError(403, `${fragment} is forbidden`);

            return client.json(schema, method, path, options);
        },
    };
}

/** This test's client, except that every read whose path has `fragment` gets `body`. */
function answering(fragment: string, body: { items: object[] }): KubernetesClient {
    return {
        ...client,
        async json(schema, method, path, options) {
            if (path.includes(fragment)) return v.parse(schema, body);

            return client.json(schema, method, path, options);
        },
    };
}

// The test cluster has no Gateway API: this client answers every HTTPRoute list with `routes`.
function withRoutes(routes: () => Promise<Route[]>): KubernetesClient {
    return {
        ...client,
        async json(schema, method, path, options) {
            if (!path.includes("/httproutes")) return client.json(schema, method, path, options);

            return v.parse(schema, { items: await routes() });
        },
    };
}

beforeAll(async () => {
    ({ k3s, kubectl, credentials } = await startK3s());
    client = kubernetesClient(credentials);

    await k3s.copyContentToContainer([{ content: foreign, target: "/tmp/foreign.yaml" }]);
    await kubectl("apply", "-f", "/tmp/foreign.yaml");
}, 240_000);

afterAll(async () => {
    await k3s?.stop();
});

describe("workloads Clowder didn't deploy", () => {
    it("lists them, leaving out Clowder's own and the cluster's", async () => {
        const workloads = await listClusterWorkloads(client);

        expect(
            workloads.flatMap(({ namespace, kind, name }) =>
                namespace === shop ? [`${kind}/${name}`] : [],
            ),
        ).toEqual([
            "CronJob/nightly",
            "CronJob/report",
            "Deployment/api",
            "Deployment/web",
            "StatefulSet/cache",
        ]);
        expect(workloads.some(({ namespace }) => namespace === "kube-system")).toBe(false);
        expect(workloads.find(({ name }) => name === "web")).toMatchObject({
            images: ["traefik/whoami:v1.10"],
            desired: 1,
            schedule: null,
        });
        expect(workloads.find(({ name }) => name === "report")).toMatchObject({
            ready: null,
            schedule: "0 3 * * *",
        });
    });

    it("snapshots one with its Service and Ingress, and none of its secrets", async () => {
        const snapshot = await workloadSnapshot(client, shop, "Deployment", "web");

        for (const kept of [
            "traefik/whoami:v1.10",
            "shop.example.com",
            "/uploads",
            "claimName: uploads",
        ])
            expect(snapshot).toContain(kept);

        for (const dropped of [
            "env-value",
            "args-value",
            "annotation-value",
            "API_KEY",
            "web-secrets",
            "/secrets",
            "secret-token-value",
        ])
            expect(snapshot).not.toContain(dropped);

        expect(
            parseManifests(snapshot).map((object) => `${object.kind}/${object.metadata.name}`),
        ).toEqual(["Deployment/web", "Service/web", "Ingress/web"]);
        expect(manifestServices(snapshot, shop)).toMatchObject([
            {
                name: "web",
                domains: ["shop.example.com"],
                internalHostname: `web.${shop}.svc.cluster.local`,
            },
        ]);
    });

    it("keeps a StatefulSet's mounts of its claim templates, and none of its secrets", async () => {
        const snapshot = await workloadSnapshot(client, shop, "StatefulSet", "cache");

        for (const dropped of ["CACHE_PASSWORD", "cache-secret-value", "sleep 3600"])
            expect(snapshot).not.toContain(dropped);

        expect(manifestVolumes(snapshot)).toMatchObject([
            {
                name: "data-cache",
                template: true,
                mounts: [{ kind: "StatefulSet", workload: "cache", path: "/data" }],
            },
        ]);
    });

    it("refuses to snapshot what Clowder deployed", async () => {
        await expect(
            workloadSnapshot(client, shop, "Deployment", "deployed-by-clowder"),
        ).rejects.toThrow("deployed by Clowder");
    });

    it("snapshots a workload when the token can't read HTTPRoutes", async () => {
        const forbidden = forbidding("/httproutes");

        expect(
            parseManifests(await workloadSnapshot(forbidden, shop, "Deployment", "web")).map(
                (object) => `${object.kind}/${object.metadata.name}`,
            ),
        ).toEqual(["Deployment/web", "Service/web", "Ingress/web"]);
    });

    it("keeps an HTTPRoute only when it sends to the workload's own Service", async () => {
        const routed = withRoutes(async () => [
            route("here", { name: "web" }),
            route("named-here", { name: "web", namespace: shop }),
            // A Service of that name in another namespace, and another API group's Service kind.
            route("elsewhere", { name: "web", namespace: "other-shop" }),
            route("not-a-service", { name: "web", group: "example.com", kind: "Service" }),
        ]);

        const objects = parseManifests(await workloadSnapshot(routed, shop, "Deployment", "web"));

        expect(
            objects.flatMap((object) =>
                object.kind === "HTTPRoute" ? [object.metadata.name] : [],
            ),
        ).toEqual(["here", "named-here"]);

        // The saved route still says where it sends.
        expect(objects.find(({ metadata }) => metadata.name === "named-here")).toMatchObject({
            spec: { rules: [{ backendRefs: [{ name: "web", namespace: shop }] }] },
        });
    });

    it("shows the pods a selector with expressions picks, and no other", async () => {
        await kubectl("-n", shop, "rollout", "status", "deployment/api", "--timeout=150s");
        await kubectl(
            "-n",
            shop,
            "wait",
            "--for=condition=Ready",
            "pod/api-canary",
            "--timeout=150s",
        );

        const objects = parseManifests(await workloadSnapshot(client, shop, "Deployment", "api"));

        // The canary has the label `app: api` too, and the selector's expressions leave it out.
        const running = (await importedContainers(client, [{ id: "api", objects }])).get("api");

        expect(running).toHaveLength(1);
        expect(running).toMatchObject([
            {
                service: "api",
                // The Deployment's pod (api-<hash>-<id>), not api-canary.
                container: {
                    Name: expect.stringMatching(/^api-[a-z0-9]+-[a-z0-9]+$/u),
                    State: { Status: "running" },
                },
            },
        ]);
    }, 180_000);

    it("shows a CronJob's running containers, from a run started by hand too", async () => {
        await kubectl("-n", shop, "create", "job", "nightly-now", "--from=cronjob/nightly");
        await kubectl(
            "-n",
            shop,
            "wait",
            "--for=jsonpath={.status.active}=1",
            "job/nightly-now",
            "--timeout=150s",
        );
        await kubectl(
            "-n",
            shop,
            "wait",
            "--for=condition=Ready",
            "pod",
            "--selector=batch.kubernetes.io/job-name=nightly-now",
            "--timeout=150s",
        );

        const objects = parseManifests(await workloadSnapshot(client, shop, "CronJob", "nightly"));

        // The run's own container, with its image and pod: the schedule placeholder has neither.
        expect(
            (await importedContainers(client, [{ id: "nightly", objects }])).get("nightly"),
        ).toMatchObject([
            {
                service: "nightly",
                container: {
                    Name: expect.stringMatching(/^nightly-now-/u),
                    Config: { Image: "busybox:1.37" },
                    State: { Status: "running" },
                },
            },
        ]);
    }, 180_000);

    it("says on its own card when it can't read a workload's pods", async () => {
        const objects = parseManifests(await workloadSnapshot(client, shop, "Deployment", "web"));

        // A role that reads workloads everywhere but pods only in its own namespaces.
        const containers = await importedContainers(forbidding("/pods"), [{ id: "web", objects }]);

        expect(containers.get("web")).toMatchObject([
            {
                service: "web",
                container: {
                    State: {
                        Status: "exited",
                        Error: expect.stringContaining("lacks the workloads permission"),
                    },
                },
            },
        ]);
    });

    it("reads a pod whose container lost its earlier state", async () => {
        const objects = parseManifests(await workloadSnapshot(client, shop, "Deployment", "web"));

        // What Kubernetes reports after an eviction: the lost container's times are null.
        const pod = {
            metadata: { name: "web-7d9f8-abcde", uid: "pod-uid", namespace: shop },
            spec: { containers: [{ name: "web", image: "traefik/whoami:v1.10" }] },
            status: {
                phase: "Running",
                containerStatuses: [
                    {
                        name: "web",
                        ready: true,
                        restartCount: 1,
                        state: { running: { startedAt: "2026-12-21T10:00:00Z" } },
                        lastState: {
                            terminated: {
                                reason: "ContainerStatusUnknown",
                                exitCode: 137,
                                startedAt: null,
                                finishedAt: null,
                            },
                        },
                    },
                ],
            },
        };

        const containers = await importedContainers(answering("/pods", { items: [pod] }), [
            { id: "web", objects },
        ]);

        expect(containers.get("web")).toMatchObject([
            { service: "web", container: { State: { Status: "running" } } },
        ]);
    });

    it("says on its own card when the API server answers with something unexpected", async () => {
        const objects = parseManifests(await workloadSnapshot(client, shop, "Deployment", "web"));

        const containers = await importedContainers(
            answering("/pods", { items: [{ metadata: { name: "no-uid" } }] }),
            [{ id: "web", objects }],
        );

        expect(containers.get("web")).toMatchObject([
            {
                service: "web",
                container: {
                    State: { Status: "exited", Error: expect.stringContaining("doesn't expect") },
                },
            },
        ]);
    });

    it("shows an imported workload's pods by its own selector, and says when it's gone", async () => {
        await kubectl("-n", shop, "rollout", "status", "deployment/web", "--timeout=150s");

        const objects = parseManifests(await workloadSnapshot(client, shop, "Deployment", "web"));
        const running = (await importedContainers(client, [{ id: "web", objects }])).get("web");

        expect(running).toMatchObject([
            { service: "web", container: { State: { Status: "running" } } },
        ]);

        const cronJob = parseManifests(await workloadSnapshot(client, shop, "CronJob", "report"));

        expect(
            (await importedContainers(client, [{ id: "report", objects: cronJob }])).get("report"),
        ).toMatchObject([
            { service: "report", container: { State: { Health: { Status: "scheduled" } } } },
        ]);

        await kubectl("-n", shop, "delete", "cronjob", "report");

        expect(
            (await importedContainers(client, [{ id: "report", objects: cronJob }])).get("report"),
        ).toMatchObject([
            {
                container: {
                    State: {
                        Status: "exited",
                        Error: expect.stringContaining("isn't in the cluster"),
                    },
                },
            },
        ]);
    }, 180_000);
});

describe("the workloads capability on a limited token", () => {
    it("reads every namespace with cluster-workloads.yaml and stays limited", async () => {
        const lab = `lab-${randomUUID().slice(0, 8)}`;

        await kubectl("create", "namespace", lab);
        await applyBeside(limitServiceAccount(await shipped("service-account.yaml"), [lab]));

        const token = await kubectl("-n", "scoped-system", "create", "token", "clowder");
        const scoped = kubernetesClient({ ...credentials, token });

        const before = await checkCluster(scoped, undefined, [lab]);

        expect(before).toMatchObject({ missing: [], unlimited: false });
        expect(before.capabilities.workloads).toBe(false);
        expect(before.missingOptional).toContain("list apps/deployments");

        await applyBeside(await shipped("cluster-workloads.yaml"));

        const after = await checkCluster(scoped, undefined, [lab]);

        expect(after).toMatchObject({ missing: [], unlimited: false });
        expect(after.capabilities.workloads).toBe(true);
        expect((await listClusterWorkloads(scoped)).some(({ name }) => name === "web")).toBe(true);

        // Reading workloads everywhere still reaches no Secret and changes nothing.
        const refused = async (method: string, path: string) => {
            const error = await scoped.send(method, path).catch((caught: Error) => caught);

            return error instanceof KubernetesApiError && error.status === 403;
        };

        expect(await refused("GET", `/api/v1/namespaces/${shop}/secrets`)).toBe(true);
        expect(await refused("DELETE", `/apis/apps/v1/namespaces/${shop}/deployments/web`)).toBe(
            true,
        );

        // Any other cluster-wide grant still lifts the limit: reading Secrets, or changing workloads.
        const leftovers: [string, string, string][] = [
            ["leftover-secrets", "get,list", "secrets"],
            ["leftover-writes", "get,list,patch", "deployments.apps"],
        ];

        for (const [role, verbs, resource] of leftovers) {
            await kubectl(
                "create",
                "clusterrole",
                role,
                `--verb=${verbs}`,
                `--resource=${resource}`,
            );
            await kubectl(
                "create",
                "clusterrolebinding",
                role,
                `--clusterrole=${role}`,
                "--serviceaccount=scoped-system:clowder",
            );

            expect((await checkCluster(scoped, undefined, [lab])).unlimited).toBe(true);

            await kubectl("delete", "clusterrolebinding", role);
            await kubectl("delete", "clusterrole", role);
        }
    }, 120_000);
});

describe("imported workloads in the API", () => {
    const databaseName = `clowder_workloads_api_test_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;
    let organizationId: string;
    let clusterId: string;
    let projectId: string;
    let resourceId: string;

    // An organization API key's call; the public API takes nothing else.
    // SAFETY: an API key call reads only the key, as `verifyApiKey` returns it.
    const keyed = (key: Pick<ApiKeyContext, "permissions" | "targets">) =>
        ({
            db,
            session: null,
            apiKey: { id: randomUUID(), name: "ci", organizationId, ...key },
        }) as Context;

    const web = { namespace: shop, kind: "Deployment" as const, name: "web" };

    beforeAll(async () => {
        process.env.APP_SECRET = "a-secure-test-encryption-key-32-characters";
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);

        const url = new URL(process.env.DATABASE_URL!);

        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        organizationId = await insertUserWithOrganization(
            db,
            "importer",
            "Importer",
            "importer@example.test",
        );

        // SAFETY: router authorization reads only the identity, session and active organization.
        context = {
            db,
            session: {
                user: { id: "importer" },
                session: {
                    id: "importer-session",
                    token: "importer-token",
                    activeOrganizationId: organizationId,
                },
            },
        } as Context;

        const cluster = await call(
            clusterRouter.createKubernetesCluster,
            {
                name: "k3s",
                server: credentials.server,
                token: credentials.token,
                certificate: credentials.certificate ?? undefined,
            },
            { context },
        );

        clusterId = cluster.id;

        const project = await call(
            projectsRouter.createProject,
            { name: "Other", clusterId },
            { context },
        );

        projectId = project.id;
    }, 120_000);

    afterAll(async () => {
        await db?.$client.end();
        await admin?.$client.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        await admin?.$client.end();
    });

    it("imports a workload onto a project's canvas, once", async () => {
        const listed = await call(clusterRouter.listWorkloads, { clusterId }, { context });

        expect(listed.find(({ name }) => name === "web")).toMatchObject({
            ...web,
            importedInto: null,
        });

        const { ids } = await call(
            resourcesRouter.importWorkloads,
            { projectId, workloads: [web] },
            { context },
        );

        expect(ids).toHaveLength(1);
        resourceId = ids[0] ?? "";

        // The public API shows it, as its project's list does.
        expect(
            await call(
                publicRouter.resources.get,
                { resourceId },
                { context: keyed({ permissions: null }) },
            ),
        ).toMatchObject({
            id: resourceId,
            projectId,
            type: "manifests",
        });

        // A second import of the same workload adds nothing.
        expect(
            await call(
                resourcesRouter.importWorkloads,
                { projectId, workloads: [web] },
                { context },
            ),
        ).toEqual({ ids: [] });

        const again = await call(clusterRouter.listWorkloads, { clusterId }, { context });

        expect(again.find(({ name }) => name === "web")?.importedInto).toEqual({
            projectId,
            project: "Other",
        });

        const graph = await call(resourcesRouter.getProjectGraph, { projectId }, { context });

        expect(graph.resources.find(({ id }) => id === resourceId)).toMatchObject({
            imported: true,
            importedWorkload: { ...web, schedule: null },
            services: [
                {
                    name: "web",
                    domains: ["shop.example.com"],
                    internalHostname: `web.${shop}.svc.cluster.local`,
                },
            ],
        });

        // Its status is read live, by the workload's own selector.
        const containers = await call(
            resourcesRouter.getProjectContainers,
            { clusterId, projectId },
            { context },
        );

        expect(containers[resourceId]).toMatchObject([
            { service: "web", container: { State: { Status: "running" } } },
        ]);
    }, 60_000);

    it("refuses every change to an imported workload", async () => {
        const scope = { projectId, resourceId };

        await expect(call(resourcesRouter.deploy, scope, { context })).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
        await expect(
            call(
                publicRouter.resources.update,
                { resourceId, name: "renamed" },
                { context: keyed({ permissions: null }) },
            ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
            call(
                publicRouter.resources.deploy,
                { resourceId },
                { context: keyed({ permissions: null }) },
            ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
            call(resourcesRouter.setPendingDelete, { ...scope, pendingDelete: true }, { context }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        // A copy would deploy a second one.
        const copies = await call(
            projectsRouter.createProject,
            { name: "Copies", clusterId },
            { context },
        );

        await expect(
            call(
                resourcesRouter.copyResource,
                { ...scope, toProjectId: copies.id, name: "web-copy" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
            call(resourcesRouter.moveResource, { ...scope, toProjectId: copies.id }, { context }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        // A forked environment has no copy of it either.
        const staging = await call(
            environmentsRouter.createEnvironment,
            { projectId, name: "staging", forkFromId: projectId },
            { context },
        );

        expect(
            await call(
                resourcesRouter.listResources,
                { projectId, environmentId: staging.id },
                { context },
            ),
        ).toEqual([]);

        // The deploy job refuses it too, should a deployment ever get past the API.
        const [row] = await db
            .select({ spec: resources.spec })
            .from(resources)
            .where(eq(resources.id, resourceId));

        const deploymentId = randomUUID();

        await db.insert(deployments).values({
            id: deploymentId,
            jobId: deploymentId,
            clusterId,
            resourceId,
            name: "DeployResource",
            spec: row?.spec ?? "",
        });
        await db.insert(resourceDeploymentInputs).values({ deploymentId, prefix: "other-web" });

        await expect(
            deployResource(db, deploymentId, AbortSignal.timeout(60_000), async () => {}),
        ).rejects.toThrow();

        const { rows } = await db.$client.query<{ error: string | null }>(
            "SELECT error FROM deployments WHERE id = $1",
            [deploymentId],
        );

        expect(rows[0]?.error).toContain("imported from the cluster");
        expect(
            await kubectl("-n", shop, "get", "deployment", "web", "-o", "jsonpath={.metadata}"),
        ).not.toContain("clowder.run");

        // The job runner ends a failed attempt; this test ran the job itself.
        await db
            .update(deployments)
            .set({ status: "failed", finishedAt: new Date() })
            .where(eq(deployments.id, deploymentId));
    }, 120_000);

    it("removes an imported workload from the project and leaves it running", async () => {
        await call(
            resourcesRouter.deleteResource,
            { projectId, resourceIds: [resourceId] },
            { context },
        );

        expect(await call(resourcesRouter.listResources, { projectId }, { context })).toEqual([]);
        expect(
            await kubectl(
                "-n",
                shop,
                "get",
                "deployment",
                "web",
                "-o",
                "jsonpath={.status.readyReplicas}",
            ),
        ).toBe("1");
        expect(await kubectl("-n", shop, "get", "pvc", "uploads", "-o", "name")).toBe(
            "persistentvolumeclaim/uploads",
        );

        // Once removed, the workload can be imported again.
        const listed = await call(clusterRouter.listWorkloads, { clusterId }, { context });

        expect(listed.find(({ name }) => name === "web")?.importedInto).toBeNull();
    }, 60_000);

    it("imports a workload once when two imports of it race", async () => {
        const api = { namespace: shop, kind: "Deployment" as const, name: "api" };

        // Holding inserts into `resources` back lets both imports read before either one saves.
        const lock = await db.$client.connect();
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE resources IN SHARE MODE");

        const imports = Promise.allSettled([
            call(resourcesRouter.importWorkloads, { projectId, workloads: [api] }, { context }),
            call(resourcesRouter.importWorkloads, { projectId, workloads: [api] }, { context }),
        ]);

        try {
            // Both wait: at the table lock, or one there and the other at the import lock.
            await expect
                .poll(
                    async () => {
                        const result = await db.$client.query<{ count: number }>(
                            `SELECT count(*)::int AS count FROM pg_stat_activity
                             WHERE datname = current_database() AND wait_event_type = 'Lock'`,
                        );

                        return result.rows[0]?.count;
                    },
                    { timeout: 15_000 },
                )
                .toBe(2);
        } finally {
            await lock.query("ROLLBACK");
            lock.release();
            await imports;
        }

        const ids = (await imports).flatMap((result) =>
            result.status === "fulfilled" ? result.value.ids : [],
        );

        expect((await imports).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(ids).toHaveLength(1);
    }, 60_000);

    it("lists and imports workloads only with an organization-wide key that reads clusters", async () => {
        const cache = { namespace: shop, kind: "StatefulSet" as const, name: "cache" };
        const permissions = { clusters: ["read" as const], resources: ["write" as const] };
        const everywhere = keyed({ permissions });

        const selected = keyed({
            permissions,
            targets: { scope: "selected", projects: new Map([[projectId, null]]) },
        });

        const noClusters = keyed({ permissions: { resources: ["write"] } });

        const refused = async (attempt: Promise<unknown>) =>
            expect(attempt).rejects.toMatchObject({ code: "FORBIDDEN" });

        await refused(call(clusterRouter.listWorkloads, { clusterId }, { context: selected }));
        await refused(
            call(
                resourcesRouter.importWorkloads,
                { projectId, workloads: [cache] },
                { context: selected },
            ),
        );
        await refused(
            call(
                resourcesRouter.importWorkloads,
                { projectId, workloads: [cache] },
                { context: noClusters },
            ),
        );

        const listed = await call(
            clusterRouter.listWorkloads,
            { clusterId },
            { context: everywhere },
        );

        expect(listed.some(({ name }) => name === "cache")).toBe(true);

        const { ids } = await call(
            resourcesRouter.importWorkloads,
            { projectId, workloads: [cache] },
            { context: everywhere },
        );

        expect(ids).toHaveLength(1);

        // Deleting it through the public API removes the card and leaves the StatefulSet.
        await call(
            publicRouter.resources.delete,
            { resourceId: ids[0] ?? "" },
            { context: everywhere },
        );

        expect(await kubectl("-n", shop, "get", "statefulset", "cache", "-o", "name")).toBe(
            "statefulset.apps/cache",
        );
    }, 60_000);
});
