import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { deployments, resourceDeploymentInputs, resources } from "@clowder/db/schema/index";
import type { StartedK3sContainer } from "@testcontainers/k3s";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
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
        ).toEqual(["CronJob/report", "Deployment/web", "StatefulSet/cache"]);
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
    let clusterId: string;
    let projectId: string;
    let resourceId: string;

    const web = { namespace: shop, kind: "Deployment" as const, name: "web" };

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
});
