import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { createDb } from "@clowder/db";
import {
    clusters,
    deployments,
    gitConnections,
    projects,
    resourceDeploymentInputs,
    resources,
    sandboxes,
    volumes,
} from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";
import * as runtime from "@clowder/workflows/runtime";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { publicOpenapiSpec } from "../../packages/api/src/openapi";
import { publicRouter } from "../../packages/api/src/public-api";
import { isString } from "../../packages/uncloud/src/guards";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

type RequestBody = Record<
    string,
    string | null | number | boolean | string[] | Record<string, string>
>;

describe("public API v1 (PostgreSQL)", () => {
    const databaseName = `clowder_public_api_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const internalProjectId = randomUUID();
    const handler = new OpenAPIHandler(publicRouter);
    const enqueue = vi.spyOn(runtime, "queueResourceDeployment").mockResolvedValue();

    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let owner: Context;
    let stranger: Context;

    // Like apps/web/src/routes/api/v1/[...rest]: an API key's context, served under /api/v1.
    async function request(context: Context, method: string, path: string, body?: RequestBody) {
        const { response } = await handler.handle(
            new Request(`http://clowder.test/api/v1${path}`, {
                method,
                headers: body ? { "content-type": "application/json" } : {},
                body: body && JSON.stringify(body),
            }),
            { prefix: "/api/v1", context },
        );

        const result = { status: response?.status, body: await response?.json() };

        // An undeclared error is sent with `defined: false` and is missing from the spec, so SDKs
        // generated from it (distilled's) can't type it. Declare it on the route with `.errors()`.
        if (result.status! >= 400) expect(result.body).toMatchObject({ defined: true });

        return result;
    }

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const organizationId = await insertUserWithOrganization(
            db,
            "owner",
            "Owner",
            "owner@example.test",
        );

        const strangerOrganizationId = await insertUserWithOrganization(
            db,
            "stranger",
            "Stranger",
            "stranger@example.test",
        );

        owner = { db, session: null, apiKey: { id: "owner-key", name: "owner", organizationId } };
        stranger = {
            db,
            session: null,
            apiKey: {
                id: "stranger-key",
                name: "stranger",
                organizationId: strangerOrganizationId,
            },
        };

        await db.insert(clusters).values({
            id: clusterId,
            name: "Main",
            organizationId,
            sidecarUrl: "http://127.0.0.1:9",
            sidecarToken: "t",
        });
        await db
            .insert(projects)
            .values({ id: internalProjectId, clusterId, name: "Internal", isInternal: true });
    });

    afterAll(async () => {
        enqueue.mockRestore();
        await db?.$client.end();

        if (admin) await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    it("creates, edits and deploys a resource, scoped to the key's organization", async () => {
        const project = await request(owner, "POST", "/projects", { name: "Shop", clusterId });

        expect(project).toMatchObject({ status: 201, body: { name: "Shop", clusterId } });
        expect(project.body).not.toHaveProperty("canvasLayout");

        const created = await request(owner, "POST", `/projects/${project.body.id}/resources`, {
            name: "api",
            spec: "services:\n  app:\n    image: nginx\n    environment:\n      FROM_SPEC: x\n",
            variables: { GREETING: "hello world" },
        });

        // `variables` replaces the ones the spec's `environment` moved there.
        expect(created).toMatchObject({
            status: 201,
            body: {
                type: "compose",
                variables: { GREETING: "hello world" },
                git: null,
                deployedSpec: null,
                latestDeployment: null,
            },
        });

        const resourceId: string = created.body.id;

        const [row] = await db
            .select({ slug: resources.slug })
            .from(resources)
            .where(eq(resources.id, resourceId));

        // Not deployed yet, so read from the saved spec.
        expect(created.body.builtins).toMatchObject({
            CLOWDER_PROJECT_NAME: "Shop",
            CLOWDER_RESOURCE_NAME: "api",
            APP_INTERNAL_HOST: `${row!.slug}-app.internal`,
        });
        expect(created.body.builtins).not.toHaveProperty("CLOWDER_DOMAIN");

        const updated = await request(owner, "PATCH", `/resources/${resourceId}`, {
            name: "web",
            description: "Storefront",
        });

        expect(updated.body).toMatchObject({
            name: "web",
            description: "Storefront",
            variables: { GREETING: "hello world" },
        });

        const deployment = await request(owner, "POST", `/resources/${resourceId}/deployments`);

        expect(deployment).toMatchObject({ status: 201, body: { status: "queued" } });
        expect(enqueue).toHaveBeenCalledWith(deployment.body.id);

        expect(await request(owner, "GET", `/deployments/${deployment.body.id}`)).toMatchObject({
            status: 200,
            body: { id: deployment.body.id, resourceId, status: "queued", error: null },
        });

        expect(await request(owner, "GET", `/resources/${resourceId}`)).toMatchObject({
            body: { latestDeployment: { id: deployment.body.id, status: "queued" } },
        });

        expect((await request(stranger, "GET", `/resources/${resourceId}`)).status).toBe(404);
        const provisioning = randomUUID();

        await db.insert(deployments).values({
            id: provisioning,
            clusterId,
            name: "ProvisionCluster",
            jobId: provisioning,
        });

        // Cluster setup runs aren't resource deploys, and their errors can hold SSH output.
        expect((await request(owner, "GET", `/deployments/${provisioning}`)).status).toBe(404);
        expect((await request(stranger, "GET", `/deployments/${deployment.body.id}`)).status).toBe(
            404,
        );
        expect((await request(stranger, "GET", "/projects")).body).toEqual([]);

        // A queued deployment blocks deletes until the worker finishes it.
        await db
            .update(deployments)
            .set({ status: "failed" })
            .where(eq(deployments.id, deployment.body.id));

        expect(await request(owner, "DELETE", `/resources/${resourceId}`)).toMatchObject({
            status: 200,
            body: { id: resourceId },
        });
        expect((await request(owner, "GET", `/resources/${resourceId}`)).status).toBe(404);
    });

    it("replaces Variables that can't be decrypted along with a new spec", async () => {
        const project = await request(owner, "POST", "/projects", { name: "Repair", clusterId });

        const created = await request(owner, "POST", `/projects/${project.body.id}/resources`, {
            name: "api",
            spec: "services:\n  app:\n    image: nginx\n",
            variables: { OLD: "1" },
        });

        const path = `/resources/${created.body.id}`;

        const spec =
            "services:\n  app:\n    image: nginx:2\n    environment:\n      FROM_SPEC: x\n";

        const damage = () =>
            db.$client.query(
                `UPDATE resources SET settings = '{"env": "enc:v1:AAAA.AAAA.AAAA.AAAA"}' WHERE id = $1`,
                [created.body.id],
            );

        await damage();
        expect(await request(owner, "GET", path)).toMatchObject({
            status: 200,
            body: { variables: {} },
        });
        // The Git source can't be read, so nothing is replaced.
        expect(
            (
                await request(owner, "PATCH", path, {
                    git: {
                        repositoryUrl: "https://git.invalid/app.git",
                        branch: "main",
                        path: "compose.yaml",
                    },
                    variables: { NEW: "2" },
                })
            ).status,
        ).toBe(502);

        const { rows: kept } = await db.$client.query<{ env: string }>(
            "SELECT settings->>'env' AS env FROM resources WHERE id = $1",
            [created.body.id],
        );

        expect(kept[0]?.env).toBe("enc:v1:AAAA.AAAA.AAAA.AAAA");
        // Without `variables` there is nothing to replace them with.
        expect((await request(owner, "PATCH", path, { spec })).status).toBe(409);

        expect(
            await request(owner, "PATCH", path, { spec, variables: { NEW: "2" } }),
        ).toMatchObject({ status: 200, body: { variables: { NEW: "2" } } });

        await damage();
        expect((await request(owner, "PATCH", path, { variables: {} })).status).toBe(200);

        const [row] = await db
            .select({ settings: resources.settings })
            .from(resources)
            .where(eq(resources.id, created.body.id));

        expect(row?.settings).toEqual({ env: "" });

        // Values the key can't see are replaced the same way.
        await damage();
        expect(
            (
                await request(
                    {
                        ...owner,
                        apiKey: { ...owner.apiKey!, permissions: { resources: ["read", "write"] } },
                    },
                    "PATCH",
                    path,
                    { spec: spec.replace("nginx:2", "nginx:3"), variables: { NEW: "3" } },
                )
            ).status,
        ).toBe(200);
        expect((await request(owner, "GET", path)).body.variables).toEqual({ NEW: "3" });
    });

    it("leaves no resource behind when its variables are refused", async () => {
        const project = await request(owner, "POST", "/projects", { name: "Refused", clusterId });

        // Another project's resource, which this key can't read.
        const hidden = await request(owner, "POST", "/projects", { name: "Hidden", clusterId });

        const secret = await request(owner, "POST", `/projects/${hidden.body.id}/resources`, {
            name: "db",
        });

        const limited: Context = {
            ...owner,
            apiKey: {
                ...owner.apiKey!,
                targets: { scope: "selected", projects: new Map([[project.body.id, null]]) },
            },
        };

        const path = `/projects/${project.body.id}/resources`;

        expect(
            (
                await request(limited, "POST", path, {
                    name: "app",
                    spec: "services:\n  app:\n    image: nginx\n",
                    variables: { A: `{{ ${secret.body.id}.TOKEN }}` },
                })
            ).status,
        ).toBeGreaterThanOrEqual(400);
        expect((await request(owner, "GET", path)).body).toEqual([]);
    });

    it("deletes a project with the volumes its deleted resources left behind", async () => {
        // A sidecar that has the volume on one machine and records what it is asked to delete.
        const deleted: string[] = [];

        const server = createServer((request, response) => {
            if (request.method === "DELETE") deleted.push(request.url ?? "");
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    items:
                        request.url === "/api/v1/machines"
                            ? [{ id: "a", name: "hazel", state: "Up" }]
                            : [{ machineId: "a", machineName: "hazel", volume: {} }],
                }),
            );
        });

        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        const sidecarClusterId = randomUUID();

        try {
            if (!address || isString(address)) throw new Error("No test sidecar address");

            await db.insert(clusters).values({
                id: sidecarClusterId,
                name: "Volumes",
                organizationId: owner.apiKey!.organizationId,
                sidecarUrl: `http://127.0.0.1:${address.port}`,
                sidecarToken: "t",
            });

            const project = await request(owner, "POST", "/projects", {
                name: "Vault",
                clusterId: sidecarClusterId,
            });

            const card = randomUUID();

            // What deleting a resource leaves: a volume card in its project.
            await db.insert(resources).values({
                id: card,
                projectId: project.body.id,
                environmentId: project.body.id,
                type: "volume",
                name: "data",
            });
            await db.insert(volumes).values({
                id: randomUUID(),
                clusterId: sidecarClusterId,
                name: "vault-data",
                resourceId: card,
            });

            // A live resource whose volume only gets a card while the project is deleted.
            const [live] = await db
                .insert(resources)
                .values({
                    id: randomUUID(),
                    projectId: project.body.id,
                    environmentId: project.body.id,
                    type: "compose",
                    name: "db",
                    spec: "services:\n  db:\n    image: postgres\nvolumes:\n  pgdata: {}\n",
                })
                .returning({ slug: resources.slug });

            expect(await request(owner, "DELETE", `/projects/${project.body.id}`)).toMatchObject({
                status: 200,
            });
            // The service goes before the volumes it used; those go in no particular order.
            expect(deleted[0]).toBe(`/api/v1/services/${live!.slug}-db`);
            expect(deleted.slice(1).toSorted()).toEqual(
                [
                    "/api/v1/machines/hazel/volumes/vault-data",
                    `/api/v1/machines/hazel/volumes/${live!.slug}-pgdata`,
                ].toSorted(),
            );
            expect(
                await db.select().from(volumes).where(eq(volumes.clusterId, sidecarClusterId)),
            ).toEqual([]);
            expect(await db.select().from(resources).where(eq(resources.id, card))).toEqual([]);
        } finally {
            server.close();
        }
    });

    it("hides internal projects", async () => {
        expect((await request(owner, "GET", `/projects/${internalProjectId}`)).status).toBe(404);
        expect(
            (await request(owner, "GET", "/projects")).body.map(({ id }: { id: string }) => id),
        ).not.toContain(internalProjectId);
    });

    it("refuses a spec edit on a Git-sourced resource and Variables on manifests", async () => {
        const projectId = randomUUID();
        const gitResourceId = randomUUID();
        const manifestsId = randomUUID();
        const connectionId = randomUUID();

        await db.insert(projects).values({ id: projectId, clusterId, name: "Sources" });
        await db.insert(gitConnections).values({
            id: connectionId,
            organizationId: owner.apiKey!.organizationId,
            name: "Forge",
            provider: "generic",
            serverUrl: "https://git.example.test",
        });
        await db.insert(resources).values([
            {
                id: gitResourceId,
                projectId,
                environmentId: projectId,
                name: "from-git",
                draftSpec: "services: {}\n",
                gitConnectionId: connectionId,
                gitSource: {
                    repositoryUrl: "https://git.example.test/shop.git",
                    branch: "main",
                    path: "compose.yaml",
                    revision: "a".repeat(40),
                    message: "Initial",
                    blob: "b".repeat(40),
                    tree: "c".repeat(40),
                    autoDeploy: true,
                    watchPath: ".",
                },
            },
            {
                id: manifestsId,
                projectId,
                environmentId: projectId,
                name: "k8s",
                type: "manifests",
                draftSpec: "",
            },
        ]);

        expect(
            await request(owner, "PATCH", `/resources/${gitResourceId}`, {
                spec: "services:\n  app:\n    image: nginx\n",
            }),
        ).toMatchObject({ status: 400, body: { message: expect.stringContaining("from Git") } });

        const read = await request(owner, "GET", `/resources/${gitResourceId}`);

        expect(read.body).toMatchObject({
            git: { connectionId, branch: "main", path: "compose.yaml" },
        });

        // A provider sends its whole state back. Re-importing would reach the (fake) Git host and
        // reset auto-deploy, so unchanged values must be no-ops.
        const { revision: _revision, ...git } = read.body.git;

        expect(
            await request(owner, "PATCH", `/resources/${gitResourceId}`, {
                name: "renamed",
                spec: read.body.spec,
                git,
            }),
        ).toMatchObject({ status: 200, body: { name: "renamed" } });

        const [row] = await db.select().from(resources).where(eq(resources.id, gitResourceId));

        expect(row?.gitSource?.autoDeploy).toBe(true);

        expect(
            await request(owner, "PATCH", `/resources/${manifestsId}`, { variables: { A: "1" } }),
        ).toMatchObject({ status: 400 });

        expect(
            await request(owner, "PATCH", `/resources/${manifestsId}`, {
                name: "k8s",
                variables: {},
            }),
        ).toMatchObject({ status: 200 });

        expect(
            (await request(owner, "PATCH", `/resources/${randomUUID()}`, { name: "x" })).status,
        ).toBe(404);
    });

    it("deploys Git-backed dashboard overrides without committing them", async () => {
        const projectId = randomUUID();
        const resourceId = randomUUID();
        const connectionId = randomUUID();
        const spec = "services:\n  app:\n    image: nginx\n";

        await db.insert(projects).values({ id: projectId, clusterId, name: "Overrides" });
        await db.insert(gitConnections).values({
            id: connectionId,
            organizationId: owner.apiKey!.organizationId,
            name: "Forge",
            provider: "generic",
            serverUrl: "https://git.example.test",
        });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "overridden",
            draftSpec: spec,
            gitConnectionId: connectionId,
            gitSource: {
                repositoryUrl: "https://git.example.test/shop.git",
                branch: "main",
                path: "compose.yaml",
                revision: "a".repeat(40),
                message: "Initial",
                blob: "b".repeat(40),
                tree: "c".repeat(40),
                autoDeploy: false,
                watchPath: ".",
            },
        });

        expect(await request(owner, "POST", `/resources/${resourceId}/deployments`)).toMatchObject({
            status: 201,
            body: { status: "queued" },
        });
    });

    it("has no built-ins for manifests, whose Compose variables don't apply", async () => {
        const projectId = randomUUID();
        const resourceId = randomUUID();

        const draftSpec = [
            "apiVersion: apps/v1",
            "kind: Deployment",
            "metadata: { name: api }",
            "spec:",
            "  selector: { matchLabels: { app: api } }",
            "  template:",
            "    metadata: { labels: { app: api } }",
            "    spec: { containers: [{ name: api, image: nginx }] }",
            "---",
            "apiVersion: v1",
            "kind: Service",
            "metadata: { name: api-svc }",
            "spec: { selector: { app: api }, ports: [{ port: 80 }] }",
            "",
        ].join("\n");

        await db.insert(projects).values({ id: projectId, clusterId, name: "Kube" });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "api",
            type: "manifests",
            draftSpec,
        });

        expect((await request(owner, "GET", `/resources/${resourceId}`)).body).toMatchObject({
            builtins: {},
        });
    });

    it("reads built-ins from the last deploy's spec and prefix, not a setting saved since", async () => {
        const projectId = randomUUID();
        const resourceId = randomUUID();
        const deploymentId = randomUUID();
        // `spec` as an earlier deploy published it, read before the latest one finished.
        const spec = "services:\n  app:\n    image: nginx\n";

        await db.insert(projects).values({ id: projectId, clusterId, name: "Prefix" });

        const [row] = await db
            .insert(resources)
            .values({
                id: resourceId,
                projectId,
                environmentId: projectId,
                name: "api",
                type: "compose",
                spec,
                draftSpec: spec,
                settings: { prefixNames: false },
            })
            .returning({ slug: resources.slug });

        await db.insert(deployments).values({
            id: deploymentId,
            clusterId,
            name: "DeployResource",
            jobId: deploymentId,
            resourceId,
            status: "ready",
            spec: "services:\n  web:\n    image: nginx\n",
        });
        await db
            .insert(resourceDeploymentInputs)
            .values({ deploymentId, prefix: row!.slug, env: "" });

        const { builtins } = (await request(owner, "GET", `/resources/${resourceId}`)).body;

        expect(builtins).toMatchObject({ WEB_INTERNAL_HOST: `${row!.slug}-web.internal` });
        expect(builtins).not.toHaveProperty("APP_INTERNAL_HOST");
    });

    it("keeps a public domain whose hostname comes from another resource", async () => {
        const projectId = randomUUID();
        const domainsId = randomUUID();
        const webId = randomUUID();

        await db.insert(projects).values({ id: projectId, clusterId, name: "Linked" });
        await db.insert(resources).values([
            {
                id: domainsId,
                projectId,
                environmentId: projectId,
                name: "domains",
                type: "compose",
                draftSpec: "services:\n  dns:\n    image: nginx\n",
                settings: { env: "DOMAIN=app.example.com\n" },
            },
            {
                id: webId,
                projectId,
                environmentId: projectId,
                name: "web",
                type: "compose",
                draftSpec:
                    "services:\n  web:\n    image: nginx\n    x-ports:\n      - ${HOST}:80/https\n",
                settings: { env: `HOST={{ ${domainsId}.DOMAIN }}\n` },
            },
        ]);

        expect((await request(owner, "GET", `/resources/${webId}`)).body).toMatchObject({
            builtins: { WEB_PUBLIC_DOMAIN: "app.example.com" },
        });
    });

    it("lists resources with their references without asking for each one", async () => {
        const projectId = randomUUID();
        const domainsId = randomUUID();
        const chainedId = randomUUID();

        await db.insert(projects).values({ id: projectId, clusterId, name: "Many" });

        const app = (name: string, env: string, id = randomUUID()) => ({
            id,
            projectId,
            environmentId: projectId,
            name,
            type: "compose" as const,
            draftSpec:
                "services:\n  web:\n    image: nginx\n    x-ports:\n      - ${HOST}:80/https\n",
            settings: { env },
        });

        const queries = async () => {
            const asked = vi.spyOn(db.$client, "query");
            const { body } = await request(owner, "GET", `/projects/${projectId}/resources`);
            const count = asked.mock.calls.length;

            asked.mockRestore();

            return { body, count };
        };

        await db
            .insert(resources)
            .values([
                app("domains", "HOST=dns.example.com\nDOMAIN=app.example.com\n", domainsId),
                app("chained", `HOST={{ ${domainsId}.DOMAIN }}\n`, chainedId),
                app("web-0", `HOST={{ ${chainedId}.HOST }}\n`),
            ]);
        const few = await queries();

        await db
            .insert(resources)
            .values(
                Array.from({ length: 5 }, (_, index) =>
                    app(`web-${index + 1}`, `HOST={{ ${chainedId}.HOST }}\n`),
                ),
            );
        const many = await queries();

        expect(many.body).toHaveLength(8);
        expect(
            many.body.filter(
                (row: { builtins: Record<string, string> }) =>
                    row.builtins.WEB_PUBLIC_DOMAIN === "app.example.com",
            ),
        ).toHaveLength(7);
        expect(few.count).toBeGreaterThan(0);
        expect(many.count).toBe(few.count);
    });

    it("keeps comments and literal quoting when the same Variables are sent back", async () => {
        const projectId = randomUUID();
        const resourceId = randomUUID();

        await db.insert(projects).values({ id: projectId, clusterId, name: "Env" });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "app",
            draftSpec: "services:\n  app:\n    image: nginx\n",
            settings: { env: "# keep me\nKEEP='a$b'\nspring.datasource.url=jdbc\nDROP=1\n" },
        });

        const read = await request(owner, "GET", `/resources/${resourceId}`);

        expect(read.body.variables).toEqual({
            KEEP: "a$b",
            "spring.datasource.url": "jdbc",
            DROP: "1",
        });

        const { DROP: _dropped, ...kept } = read.body.variables;

        expect(
            await request(owner, "PATCH", `/resources/${resourceId}`, {
                variables: { ...kept, NEW: "x y" },
            }),
        ).toMatchObject({ status: 200, body: { variables: { ...kept, NEW: "x y" } } });

        const [row] = await db.select().from(resources).where(eq(resources.id, resourceId));

        expect(row?.settings).toEqual({
            env: "# keep me\nKEEP='a$b'\nspring.datasource.url=jdbc\nNEW=\"x y\"\n",
        });

        expect(
            await request(owner, "PATCH", `/resources/${resourceId}`, {
                name: "renamed",
                variables: { "A=B": "1" },
            }),
        ).toMatchObject({ status: 400 });
        expect((await request(owner, "GET", `/resources/${resourceId}`)).body.name).toBe("app");
    });

    it("refuses sessions and invalid keys: only API keys reach /api/v1", async () => {
        // SAFETY: the gate only checks that no API key is present.
        const cookie = {
            db,
            session: {
                user: { id: "owner" },
                session: { activeOrganizationId: owner.apiKey!.organizationId },
            },
        } as Context;

        expect((await request(cookie, "GET", "/projects")).status).toBe(401);
        expect(
            (await request(cookie, "POST", "/projects", { name: "Sneaky", clusterId })).status,
        ).toBe(401);
        expect(
            (await request({ db, session: null, apiKey: null }, "GET", "/projects")).status,
        ).toBe(401);
    });

    it("manages a project's environments, scoped to the key's organization", async () => {
        const { body: project } = await request(owner, "POST", "/projects", {
            name: "Staged",
            clusterId,
        });

        const path = `/projects/${project.id}/environments`;
        const created = await request(owner, "POST", path, { name: "staging" });

        expect(created).toEqual({
            status: 201,
            body: {
                id: expect.any(String),
                projectId: project.id,
                name: "staging",
                namespace: null,
            },
        });
        expect(await request(owner, "POST", path, { name: "staging" })).toMatchObject({
            status: 409,
        });

        const environment = `/environments/${created.body.id}`;

        for (const [method, body] of [["GET"], ["PATCH", { name: "qa" }], ["DELETE"]] as const)
            expect((await request(stranger, method, environment, body)).status).toBe(404);

        expect((await request(stranger, "GET", path)).status).toBe(404);
        expect((await request(owner, "GET", `/environments/${internalProjectId}`)).status).toBe(
            404,
        );

        expect((await request(owner, "PATCH", environment, { name: "qa" })).body).toEqual({
            ...created.body,
            name: "qa",
        });
        expect((await request(owner, "GET", path)).body).toEqual([
            { id: project.id, projectId: project.id, name: "production", namespace: null },
            { ...created.body, name: "qa" },
        ]);

        expect((await request(owner, "DELETE", `/environments/${project.id}`)).status).toBe(400);
        expect(await request(owner, "DELETE", environment)).toEqual({
            status: 200,
            body: { id: created.body.id },
        });
        expect((await request(owner, "GET", environment)).status).toBe(404);
    });

    it("refuses a broken spec, or Variables its environment can't take, before saving anything", async () => {
        const project = await request(owner, "POST", "/projects", { name: "Checks", clusterId });

        const before = (await request(owner, "GET", `/projects/${project.body.id}/resources`)).body;

        // Moved out of the spec, the value is single-quoted, so it can't later hold both ' and $.
        expect(
            await request(owner, "POST", `/projects/${project.body.id}/resources`, {
                name: "quoted",
                spec: "services:\n  app:\n    image: nginx\n    environment:\n      QUOTED: 'say \"hi\"'\n",
                variables: { QUOTED: "it's $HOME" },
            }),
        ).toMatchObject({ status: 400 });
        expect(
            (await request(owner, "GET", `/projects/${project.body.id}/resources`)).body,
        ).toEqual(before);

        const created = await request(owner, "POST", `/projects/${project.body.id}/resources`, {
            name: "app",
            spec: "services:\n  app:\n    image: nginx\n",
        });

        expect(
            await request(owner, "PATCH", `/resources/${created.body.id}`, {
                name: "renamed",
                spec: "services: [not, a, map\n",
            }),
        ).toMatchObject({ status: 400 });
        expect((await request(owner, "GET", `/resources/${created.body.id}`)).body).toMatchObject({
            name: "app",
            spec: created.body.spec,
        });
    });

    it("returns the declared 502 when the Git host can't be reached", async () => {
        const project = await request(owner, "POST", "/projects", { name: "Git", clusterId });

        // `.invalid` never resolves (RFC 2606), so the host lookup fails with or without network.
        const created = await request(owner, "POST", `/projects/${project.body.id}/resources`, {
            name: "app",
            git: {
                repositoryUrl: "https://git.invalid/app.git",
                branch: "main",
                path: "compose.yaml",
            },
        });

        expect(created).toMatchObject({ status: 502, body: { code: "BAD_GATEWAY" } });
    });

    it("creates, lists, execs, stops, starts and destroys a sandbox over /api/v1", async () => {
        const calls: { method: string; url: string; body?: string }[] = [];

        const server = createServer(async (req, res) => {
            const chunks: Buffer[] = [];

            for await (const chunk of req) chunks.push(Buffer.from(chunk));

            const body = Buffer.concat(chunks).toString();
            calls.push({ method: req.method ?? "", url: req.url ?? "", body: body || undefined });

            res.writeHead(200, { "Content-Type": "application/json" });

            if (req.method === "GET" && req.url?.startsWith("/api/v1/services/")) {
                res.end(
                    JSON.stringify({
                        id: "svc-1",
                        name: "sandbox",
                        mode: "replicated",
                        containers: [
                            {
                                machineId: "m1",
                                machineName: "hazel",
                                container: { Id: "ctr-1", State: { Running: true } },
                            },
                        ],
                        hookContainers: [],
                    }),
                );

                return;
            }

            if (req.method === "POST" && req.url?.endsWith("/exec")) {
                res.end(
                    JSON.stringify({
                        exitCode: 0,
                        stdout: "ok\n",
                        stderr: "",
                        truncated: false,
                    }),
                );

                return;
            }

            res.end(JSON.stringify({ status: "ok" }));
        });

        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        const sidecarClusterId = randomUUID();
        const pinnedImage = `pkg.bar/sandbox:latest@sha256:${"a".repeat(64)}`;
        const publicKey = `ssh-ed25519 ${"A".repeat(68)} agent@ci`;

        try {
            if (!address || isString(address)) throw new Error("No test sidecar address");

            await db.insert(clusters).values({
                id: sidecarClusterId,
                name: "Sandboxes",
                organizationId: owner.apiKey!.organizationId,
                sidecarUrl: `http://127.0.0.1:${address.port}`,
                sidecarToken: "t",
            });

            const project = await request(owner, "POST", "/projects", {
                name: "Agents",
                clusterId: sidecarClusterId,
            });

            const created = await request(owner, "POST", `/projects/${project.body.id}/sandboxes`, {
                image: pinnedImage,
                authorizedKeys: publicKey,
                cpus: 2,
                memory: "1g",
                ttlSeconds: 600,
                env: { AGENT: "1" },
            });

            expect(created).toMatchObject({
                status: 201,
                body: {
                    projectId: project.body.id,
                    clusterId: sidecarClusterId,
                    image: pinnedImage,
                    status: "provisioning",
                    sshHost: null,
                    sshCommand: null,
                    cpus: 2,
                    memory: "1g",
                    ephemeral: false,
                },
            });

            const sandboxId: string = created.body.id;

            expect(
                (await request(owner, "GET", `/projects/${project.body.id}/sandboxes`)).body,
            ).toHaveLength(1);
            expect((await request(stranger, "GET", `/sandboxes/${sandboxId}`)).status).toBe(404);

            // Simulate ProvisionSandbox finishing.
            await db
                .update(sandboxes)
                .set({ status: "running", sshHost: "203.0.113.10" })
                .where(eq(sandboxes.resourceId, sandboxId));

            const running = await request(owner, "GET", `/sandboxes/${sandboxId}`);

            expect(running.body.sshCommand).toBe(
                `ssh -p ${created.body.sshPort} root@203.0.113.10`,
            );

            const execResult = await request(owner, "POST", `/sandboxes/${sandboxId}/exec`, {
                command: ["echo", "ok"],
                cwd: "/root",
                env: { FOO: "bar" },
                timeoutSeconds: 15,
            });

            expect(execResult).toMatchObject({
                status: 200,
                body: { exitCode: 0, stdout: "ok\n", stderr: "", truncated: false },
            });

            const execCallBody = calls.find((entry) => entry.url.endsWith("/exec"))?.body ?? "";

            expect(execCallBody).toContain('"timeoutSeconds":15');
            expect(execCallBody).toContain('timeout -k 2 \\"$t\\"');
            expect(execCallBody).toContain('"cd \\"$1\\" && shift && exec \\"$@\\""');

            const stopped = await request(owner, "POST", `/sandboxes/${sandboxId}/stop`);

            expect(stopped).toMatchObject({ status: 200, body: { status: "stopped" } });
            expect(
                (
                    await request(owner, "POST", `/sandboxes/${sandboxId}/exec`, {
                        command: ["true"],
                    })
                ).status,
            ).toBe(412);

            const started = await request(owner, "POST", `/sandboxes/${sandboxId}/start`);

            expect(started).toMatchObject({ status: 200, body: { status: "running" } });

            const destroyed = await request(
                owner,
                "DELETE",
                `/sandboxes/${sandboxId}?deleteVolume=true`,
            );

            expect(destroyed).toMatchObject({
                status: 200,
                body: { id: sandboxId, status: "destroying" },
            });

            const [row] = await db
                .select({ ephemeral: sandboxes.ephemeral })
                .from(sandboxes)
                .where(eq(sandboxes.resourceId, sandboxId));

            expect(row?.ephemeral).toBe(true);
        } finally {
            server.close();
        }
    });

    it("detaching Git with the same spec still moves its environment into Variables", async () => {
        const projectId = randomUUID();
        const resourceId = randomUUID();
        const connectionId = randomUUID();
        const spec = "services:\n  app:\n    image: nginx\n    environment:\n      FOO: old\n";

        await db.insert(projects).values({ id: projectId, clusterId, name: "Detach" });
        await db.insert(gitConnections).values({
            id: connectionId,
            organizationId: owner.apiKey!.organizationId,
            name: "Detach forge",
            provider: "generic",
            serverUrl: "https://git.example.test",
        });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "detached",
            draftSpec: spec,
            gitConnectionId: connectionId,
            gitSource: {
                repositoryUrl: "https://git.example.test/shop.git",
                branch: "main",
                path: "compose.yaml",
                revision: "a".repeat(40),
                message: "Initial",
                blob: "b".repeat(40),
                tree: "c".repeat(40),
                autoDeploy: false,
                watchPath: ".",
            },
        });

        const patched = await request(owner, "PATCH", `/resources/${resourceId}`, {
            git: null,
            spec,
            variables: { FOO: "new" },
        });

        expect(patched).toMatchObject({
            status: 200,
            body: { git: null, variables: { FOO: "new" } },
        });
        expect(patched.body.spec).not.toContain("old");
    });

    // Providers are generated from this. Regenerate with `pnpm exec vp test run tests/api/public-api.test.ts -u`
    // and review the diff: a removed or renamed field breaks every Terraform and Alchemy user.
    it("matches the committed v1 contract", async () => {
        const spec = await publicOpenapiSpec({
            url: "{origin}/api/v1",
            variables: { origin: { default: "https://clowder.example.com" } },
        });

        await expect(`${JSON.stringify(spec, null, 4)}\n`).toMatchFileSnapshot(
            "../../apps/site/openapi-v1.json",
        );
    });
});
