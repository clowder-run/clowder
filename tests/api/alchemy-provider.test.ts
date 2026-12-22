import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import * as Test from "@alchemy.run/test/Vitest";
import * as Clowder from "@clowder-run/alchemy";
import * as Drift from "alchemy/Drift";
import * as ClowderSdk from "@distilled.cloud/clowder";
import { environmentOf, requireNamespace } from "@clowder-run/alchemy/Client";
import { composeSpec } from "@clowder-run/alchemy/Container";
import { clusters, deployments, projects, resources } from "@clowder/db/schema/index";
import * as runtime from "@clowder/workflows/runtime";
import { eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { afterAll, beforeAll, expect, test as plainTest, vi } from "vite-plus/test";
import { apiKey, close, listen, port, serveClowderApi } from "../clowder-api";

/*
 * The provider against the real /api/v1 handler over HTTP. No worker runs here: a queued
 * deployment ends as `outcome` says, and a stub sidecar answers 404 to everything, which
 * removal reads as "already gone from the cluster".
 */

let api: Awaited<ReturnType<typeof serveClowderApi>>;

let sidecar: Server;

const clusterId = randomUUID();

const otherClusterId = randomUUID();

let outcome: "ready" | "failed" | "held" = "ready";

const enqueue = vi
    .spyOn(runtime, "queueResourceDeployment")
    .mockImplementation(async (deploymentId) => {
        if (outcome === "held") return;

        await finish(deploymentId, outcome);
    });

async function finish(deploymentId: string, status: "ready" | "failed") {
    await api.db
        .update(deployments)
        .set({
            status,
            finishedAt: new Date(),
            error: status === "failed" ? "image not found" : null,
        })
        .where(eq(deployments.id, deploymentId));

    if (status === "ready")
        await api.db.execute(
            sql`UPDATE resources SET spec = d.spec FROM deployments d WHERE d.id = ${deploymentId} AND resources.id = d.resource_id`,
        );
}

beforeAll(async () => {
    api = await serveClowderApi("alchemy");
    sidecar = await listen(createServer((_, res) => res.writeHead(404).end()));

    const cluster = {
        organizationId: api.organizationId,
        sidecarUrl: `http://127.0.0.1:${port(sidecar)}`,
        sidecarToken: "t",
    };

    await api.db.insert(clusters).values([
        { ...cluster, id: clusterId, name: "Main" },
        { ...cluster, id: otherClusterId, name: "Other" },
    ]);
});

afterAll(async () => {
    enqueue.mockRestore();
    await close(sidecar);
    await api?.stop();
});

const { test } = Test.make({ providers: Clowder.providers() });

type Body = Record<string, string | Record<string, string>>;

/** Calls /api/v1 directly, as someone editing in the dashboard or a script would. */
async function dashboard(method: string, path: string, body?: Body) {
    const response = await fetch(`${process.env.CLOWDER_URL}/api/v1${path}`, {
        method,
        headers: body
            ? { "x-api-key": apiKey, "content-type": "application/json" }
            : { "x-api-key": apiKey },
        body: body && JSON.stringify(body),
    });

    if (!response.ok) throw new Error(`${method} ${path}: ${await response.text()}`);

    return response.json();
}

const projectRow = (id: string) =>
    Effect.promise(async () => {
        const [row] = await api.db.select().from(projects).where(eq(projects.id, id));

        return row;
    });

const resourceRow = (id: string) =>
    Effect.promise(async () => {
        const [row] = await api.db.select().from(resources).where(eq(resources.id, id));

        return row;
    });

const deploymentsOf = (resourceId: string) =>
    Effect.promise(() =>
        api.db
            .select({ id: deployments.id, status: deployments.status })
            .from(deployments)
            .where(eq(deployments.resourceId, resourceId)),
    );

const spec = "services:\n  web:\n    image: nginx\n";

const webRows = Effect.promise(() =>
    api.db.select({ id: resources.id }).from(resources).where(eq(resources.name, "web")),
);

/** `alchemy drift`: a plain apply with unchanged props never looks at what is live. */
const drift = (stack: Test.ScratchStack, mode: "detect" | "repair") =>
    (mode === "detect" ? Drift.detect : Drift.repair)({
        name: stack.name,
        stage: stack.stage,
    }).pipe(Effect.provide(stack.state));

const actions = (result: Drift.DriftResult) =>
    Object.fromEntries(
        Object.values(result.resources).map(({ logicalId, action }) => [logicalId, action]),
    );

type AppOptions = {
    variables?: Record<string, string>;
    spec?: string;
    projectName?: string;
    description?: string;
    cluster?: string;
    resourceProject?: "app" | "other";
};

const app = (options: AppOptions = {}) =>
    Effect.gen(function* () {
        const project = yield* Clowder.Project("app", {
            name: options.projectName ?? "App",
            description: options.description,
            clusterId: options.cluster ?? clusterId,
        });

        const other = yield* Clowder.Project("other", { name: "Other", clusterId });

        const web = yield* Clowder.Resource("web", {
            projectId: options.resourceProject === "other" ? other.projectId : project.projectId,
            name: "web",
            spec: options.spec ?? spec,
            variables: options.variables,
        });

        return { project, other, web };
    });

test.provider(
    "a project is created, kept, renamed, cleared and destroyed",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app({ description: "Shop front" }));

            expect(created.project).toEqual({
                projectId: expect.any(String),
                name: "App",
                description: "Shop front",
                clusterId,
                namespace: null,
            });

            const before = yield* projectRow(created.project.projectId);
            yield* stack.deploy(app({ description: "Shop front" }));

            // Nothing changed, so nothing was written.
            expect((yield* projectRow(created.project.projectId))?.updatedAt).toEqual(
                before?.updatedAt,
            );

            const renamed = yield* stack.deploy(app({ projectName: "Shop" }));

            expect(renamed.project).toMatchObject({
                projectId: created.project.projectId,
                name: "Shop",
                description: null,
            });

            yield* stack.destroy();

            expect(yield* projectRow(created.project.projectId)).toBeUndefined();
            expect(yield* resourceRow(created.web.resourceId)).toBeUndefined();
        }),
    { timeout: 60_000 },
);

test.provider(
    "edits made in the dashboard are drift: detected, then put back and deployed by a repair",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app({ variables: { GREETING: "hello" } }));
            const { projectId } = created.project;
            const { resourceId } = created.web;

            yield* Effect.promise(() =>
                Promise.all([
                    dashboard("PATCH", `/projects/${projectId}`, { name: "Renamed" }),
                    dashboard("PATCH", `/resources/${resourceId}`, {
                        variables: { GREETING: "edited" },
                    }),
                ]),
            );

            expect(actions(yield* drift(stack, "detect"))).toEqual({
                app: "drifted",
                other: "unchanged",
                web: "drifted",
            });

            yield* drift(stack, "repair");

            expect((yield* projectRow(projectId))?.name).toBe("App");
            expect(
                yield* Effect.promise(() => dashboard("GET", `/resources/${resourceId}`)),
            ).toMatchObject({
                variables: { GREETING: "hello" },
            });
            // The restored Variables were deployed too.
            expect(yield* deploymentsOf(resourceId)).toHaveLength(2);
            expect(actions(yield* drift(stack, "detect"))).toEqual({
                app: "unchanged",
                other: "unchanged",
                web: "unchanged",
            });

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "deleted in the dashboard, a project and its resource are missing drift, created again, and destroy still works",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app());

            yield* Effect.promise(() =>
                dashboard("DELETE", `/projects/${created.project.projectId}`),
            );

            expect(actions(yield* drift(stack, "detect"))).toEqual({
                app: "missing",
                other: "unchanged",
                web: "missing",
            });

            yield* drift(stack, "repair").pipe(Effect.ignore);

            // The resource's stored props still name the deleted project; the next apply moves it.
            const recreated = yield* stack.deploy(app());

            expect(recreated.project.projectId).not.toBe(created.project.projectId);
            expect(recreated.web.projectId).toBe(recreated.project.projectId);
            expect(yield* webRows).toEqual([{ id: recreated.web.resourceId }]);
            expect(yield* deploymentsOf(recreated.web.resourceId)).toEqual([
                expect.objectContaining({ status: "ready" }),
            ]);

            yield* Effect.promise(() =>
                dashboard("DELETE", `/resources/${recreated.web.resourceId}`),
            );

            // Already gone is what destroy wanted.
            yield* stack.destroy();

            expect(yield* projectRow(recreated.project.projectId)).toBeUndefined();
        }),
    { timeout: 60_000 },
);

test.provider(
    "moving a project to another cluster, or a resource to another project, replaces it",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app());
            const moved = yield* stack.deploy(app({ cluster: otherClusterId }));

            expect(moved.project).toMatchObject({ clusterId: otherClusterId });
            expect(moved.project.projectId).not.toBe(created.project.projectId);
            expect(yield* projectRow(created.project.projectId)).toBeUndefined();

            const rehomed = yield* stack.deploy(
                app({ cluster: otherClusterId, resourceProject: "other" }),
            );

            expect(rehomed.web.projectId).toBe(rehomed.other.projectId);
            expect(rehomed.web.resourceId).not.toBe(moved.web.resourceId);
            expect(yield* resourceRow(moved.web.resourceId)).toBeUndefined();

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

/** For calling a provider's `list` and `read` outside a stack. */
const credentials = () =>
    Layer.mergeAll(
        FetchHttpClient.layer,
        ClowderSdk.credentials({
            url: process.env.CLOWDER_URL!,
            apiKey: Redacted.make(apiKey),
        }),
    );

type StagedOptions = { name?: string; webIn?: "production" | "staging" };

const staged = ({ name = "staging", webIn = "staging" }: StagedOptions = {}) =>
    Effect.gen(function* () {
        const project = yield* Clowder.Project("app", { name: "App", clusterId });
        const { projectId } = project;
        const staging = yield* Clowder.Environment("staging", { projectId, name });

        const web = yield* Clowder.Resource("web", {
            projectId,
            environmentId: webIn === "staging" ? staging.environmentId : undefined,
            name: "web",
            spec,
        });

        return { project, staging, web };
    });

const environmentNames = (projectId: string) =>
    Effect.promise(async () => {
        const list: { name: string }[] = await dashboard(
            "GET",
            `/projects/${projectId}/environments`,
        );

        return list.map(({ name }) => name);
    });

test.provider(
    "a resource goes to production unless it names an environment, and moving it replaces it",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(staged({ webIn: "production" }));
            const { projectId } = created.project;
            const { environmentId } = created.staging;

            // Production's id is the project's.
            expect(created.web.environmentId).toBe(projectId);
            expect((yield* resourceRow(created.web.resourceId))?.environmentId).toBe(projectId);

            const moved = yield* stack.deploy(staged());

            expect(moved.web.environmentId).toBe(environmentId);
            expect(moved.web.resourceId).not.toBe(created.web.resourceId);
            expect(yield* resourceRow(created.web.resourceId)).toBeUndefined();
            expect((yield* resourceRow(moved.web.resourceId))?.environmentId).toBe(environmentId);

            // Renamed in place, so what runs in it stays.
            const renamed = yield* stack.deploy(staged({ name: "qa" }));

            expect(renamed.staging).toEqual({
                environmentId,
                projectId,
                name: "qa",
                namespace: null,
            });
            expect(renamed.web.resourceId).toBe(moved.web.resourceId);
            expect(yield* environmentNames(projectId)).toEqual(["production", "qa"]);

            const listed = yield* Clowder.Environment.Provider.pipe(
                Effect.flatMap((provider) => provider.list()),
                Effect.provide(Clowder.EnvironmentProvider()),
                Effect.provide(credentials()),
            );

            // Not production, which can't be deleted.
            expect(listed).toEqual([renamed.staging]);

            yield* stack.destroy();

            expect(yield* projectRow(projectId)).toBeUndefined();
        }),
    { timeout: 60_000 },
);

test.provider(
    "an environment deleted in the dashboard is created again with its resource",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(staged());

            yield* Effect.promise(() =>
                dashboard("DELETE", `/environments/${created.staging.environmentId}`),
            );

            expect(yield* resourceRow(created.web.resourceId)).toBeUndefined();
            expect(actions(yield* drift(stack, "detect"))).toEqual({
                app: "unchanged",
                staging: "missing",
                web: "missing",
            });

            yield* drift(stack, "repair").pipe(Effect.ignore);

            const recreated = yield* stack.deploy(staged());

            expect(recreated.staging.environmentId).not.toBe(created.staging.environmentId);
            expect(recreated.web.environmentId).toBe(recreated.staging.environmentId);

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "a Compose environment moved into Variables is no change on the next apply",
    (stack) =>
        Effect.gen(function* () {
            const withEnvironment = `${spec}    environment:\n      FROM_SPEC: x\n`;
            const created = yield* stack.deploy(app({ spec: withEnvironment }));

            expect(created.web.variables).toEqual({ FROM_SPEC: "x" });
            expect((yield* resourceRow(created.web.resourceId))?.draftSpec).not.toContain(
                "FROM_SPEC",
            );

            const before = yield* resourceRow(created.web.resourceId);
            yield* stack.deploy(app({ spec: withEnvironment }));

            expect((yield* resourceRow(created.web.resourceId))?.updatedAt).toEqual(
                before?.updatedAt,
            );
            expect(yield* deploymentsOf(created.web.resourceId)).toHaveLength(1);

            // `variables` replaces what the environment moved there.
            const replaced = yield* stack.deploy(
                app({ spec: withEnvironment, variables: { ONLY: "this" } }),
            );

            expect(replaced.web.variables).toEqual({ ONLY: "this" });

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "a resource whose first deployment fails is removed, so the retry doesn't duplicate it",
    (stack) =>
        Effect.gen(function* () {
            outcome = "failed";

            const error = yield* stack.deploy(app()).pipe(Effect.flip);

            expect(String(error)).toContain("image not found");
            expect(yield* webRows).toEqual([]);

            outcome = "ready";

            const retried = yield* stack.deploy(app());

            expect(yield* webRows).toEqual([{ id: retried.web.resourceId }]);
            expect(yield* deploymentsOf(retried.web.resourceId)).toEqual([
                expect.objectContaining({ status: "ready" }),
            ]);

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "a failed update keeps the resource, and the next apply deploys again",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app({ variables: { V: "1" } }));
            const { resourceId } = created.web;

            outcome = "failed";

            const error = yield* stack.deploy(app({ variables: { V: "2" } })).pipe(Effect.flip);

            expect(String(error)).toContain("image not found");
            // Saved, though not deployed: the dashboard shows what the apply asked for.
            expect(yield* webRows).toEqual([{ id: resourceId }]);

            outcome = "ready";

            const retried = yield* stack.deploy(app({ variables: { V: "2" } }));

            expect(retried.web).toMatchObject({ resourceId, variables: { V: "2" } });
            expect((yield* deploymentsOf(resourceId)).map(({ status }) => status)).toEqual([
                "ready",
                "failed",
                "ready",
            ]);

            // Nothing changed and the last deployment is ready, so nothing deploys.
            yield* stack.deploy(app({ variables: { V: "2" } }));
            expect(yield* deploymentsOf(resourceId)).toHaveLength(3);

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "a key that can't read values fails before it saves a change it couldn't see",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app({ variables: { V: "1" } }));

            api.key.permissions = {
                projects: ["read"],
                resources: ["read", "write", "deploy"],
            };

            const error = yield* stack
                .deploy(app({ variables: { V: "2" } }))
                .pipe(
                    Effect.flip,
                    Effect.ensuring(Effect.sync(() => (api.key.permissions = undefined))),
                );

            expect(String(error)).toContain("Secrets permission");
            expect((yield* resourceRow(created.web.resourceId))?.settings).toMatchObject({
                env: expect.stringContaining("1"),
            });

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "a repair waits for a deployment already in flight instead of repeating it, and redeploys when it fails",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app());
            const { resourceId } = created.web;

            const startHeld = Effect.promise(async () => {
                outcome = "held";

                const deployment = await dashboard(
                    "POST",
                    `/resources/${resourceId}/deployments`,
                    {},
                );

                outcome = "ready";

                // SAFETY: POST /resources/{id}/deployments returns the deployment's id.
                return deployment.id as string;
            });

            const inFlight = yield* startHeld;
            setTimeout(() => void finish(inFlight, "ready"), 3_000);

            yield* drift(stack, "repair");

            expect(yield* deploymentsOf(resourceId)).toHaveLength(2);

            const failing = yield* startHeld;
            setTimeout(() => void finish(failing, "failed"), 3_000);

            yield* drift(stack, "repair");

            const all = yield* deploymentsOf(resourceId);

            expect(all).toHaveLength(3 + 1);
            expect(all.find(({ id }) => id === failing)?.status).toBe("failed");

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "a spec the API refuses fails the apply and creates nothing",
    (stack) =>
        Effect.gen(function* () {
            const error = yield* stack.deploy(app({ spec: "services: [nope" })).pipe(Effect.flip);

            expect(String(error)).toContain("BadRequest: Invalid compose YAML");

            expect(yield* webRows).toEqual([]);

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "list finds every project and resource, and read finds only what still exists",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app());

            const listed = yield* Effect.gen(function* () {
                const projectProvider = yield* Clowder.Project.Provider;
                const resourceProvider = yield* Clowder.Resource.Provider;

                return {
                    projects: yield* projectProvider.list(),
                    resources: yield* resourceProvider.list(),
                    // `read` is optional to Alchemy; this provider has one.
                    gone: yield* resourceProvider.read!({
                        id: "web",
                        fqn: "web",
                        instanceId: "web",
                        olds: { projectId: created.project.projectId, name: "web" },
                        output: { ...created.web, resourceId: randomUUID() },
                    }),
                };
            }).pipe(
                Effect.provide(
                    Layer.mergeAll(Clowder.ProjectProvider(), Clowder.ResourceProvider()),
                ),
                Effect.provide(credentials()),
            );

            expect(listed.projects).toEqual(
                expect.arrayContaining([created.project, created.other]),
            );
            expect(listed.resources).toEqual([created.web]);
            expect(listed.gone).toBeUndefined();

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

const container = (memory: string, variables?: Record<string, string>) =>
    Effect.gen(function* () {
        const project = yield* Clowder.Project("app", { name: "App", clusterId });

        return yield* Clowder.Resource("db", {
            projectId: project.projectId,
            name: "db",
            image: "postgres:18-alpine",
            ports: [
                { internal: 80, hostname: "db.example.com" },
                { internal: 5432, external: 15432 },
            ],
            healthcheck: { cmd: "pg_isready", retries: 5 },
            memory,
            variables,
        });
    });

test.provider(
    "an image resource gets its Compose file written for it, and redeploys only when it changes",
    (stack) =>
        Effect.gen(function* () {
            const db = yield* stack.deploy(container("512m", { POSTGRES_PASSWORD: "secret" }));

            expect(db.spec).toBe(
                [
                    "services:",
                    "  db:",
                    "    image: postgres:18-alpine",
                    "    x-ports:",
                    "      - db.example.com:80/https",
                    "      - 15432:5432/tcp@host",
                    "    healthcheck:",
                    "      test: pg_isready",
                    "      retries: 5",
                    "    mem_limit: 512m",
                    "",
                ].join("\n"),
            );
            expect(db.variables).toEqual({ POSTGRES_PASSWORD: "secret" });

            yield* stack.deploy(container("512m", { POSTGRES_PASSWORD: "secret" }));
            expect(yield* deploymentsOf(db.resourceId)).toHaveLength(1);

            // Leaving `variables` out clears them, since the container has no other environment.
            const resized = yield* stack.deploy(container("1g"));
            expect(resized.spec).toContain("mem_limit: 1g");
            expect(resized.variables).toEqual({});
            expect(yield* deploymentsOf(db.resourceId)).toHaveLength(2);

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

test.provider(
    "a resource reaches another by its internal host",
    (stack) =>
        Effect.gen(function* () {
            const linked = Effect.gen(function* () {
                const project = yield* Clowder.Project("app", { name: "App", clusterId });

                const db = yield* Clowder.Resource("db", {
                    projectId: project.projectId,
                    name: "db",
                    image: "postgres:18-alpine",
                });

                const web = yield* Clowder.Resource("web", {
                    projectId: project.projectId,
                    name: "web",
                    image: "nginx",
                    variables: { DATABASE_HOST: db.builtins.DB_INTERNAL_HOST! },
                });

                return { db, web };
            });

            const { db, web } = yield* stack.deploy(linked);
            const { slug } = (yield* resourceRow(db.resourceId))!;

            // What `{{ <db id>.DB_INTERNAL_HOST }}` resolves to: the prefixed service name.
            // No CLOWDER_DOMAIN: the stub sidecar doesn't answer.
            expect(db.builtins).toEqual({
                CLOWDER_PREFIX: slug,
                CLOWDER_PROJECT_NAME: "App",
                CLOWDER_PROJECT_ID: db.projectId,
                CLOWDER_RESOURCE_NAME: "db",
                CLOWDER_RESOURCE_ID: db.resourceId,
                DB_SERVICE_NAME: `${slug}-db`,
                DB_INTERNAL_HOST: `${slug}-db.internal`,
            });
            expect(web.variables).toEqual({ DATABASE_HOST: `${slug}-db.internal` });

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);

plainTest(
    "a Clowder that ignores the namespace fails the create and leaves nothing behind",
    async () => {
        const remove = vi.fn();

        const check = (created: { namespace?: string | null }) =>
            Effect.runPromise(
                requireNamespace({ namespace: "prod\n" }, created, Effect.sync(remove)).pipe(
                    Effect.match({ onSuccess: () => "kept", onFailure: ({ message }) => message }),
                ),
            );

        expect(await check({ namespace: "prod" })).toBe("kept");
        expect(remove).not.toHaveBeenCalled();
        expect(await check({})).toContain("Upgrade it first");
        expect(remove).toHaveBeenCalledOnce();
    },
);

// Else upgrading the provider would replace everything deployed before environments.
plainTest("state saved without an environment means production", () => {
    expect(environmentOf({ projectId: "project" })).toBe("project");
    expect(environmentOf({ projectId: "project", environmentId: "staging" })).toBe("staging");
});

// Not deployed above: removing a resource with volumes asks the stub sidecar which to keep.
plainTest("named volumes are declared at the top level", () => {
    expect(
        composeSpec("db", {
            image: "postgres",
            volumes: [{ name: "data", containerPath: "/data", readOnly: true }],
        }),
    ).toBe(
        "services:\n  db:\n    image: postgres\n    volumes:\n      - data:/data:ro\nvolumes:\n  data: {}\n",
    );
});

test.provider(
    "a config saved in the dashboard but never deployed is deployed by an apply that sets it",
    (stack) =>
        Effect.gen(function* () {
            const created = yield* stack.deploy(app());
            const { resourceId } = created.web;
            const edited = "services:\n  web:\n    image: caddy\n";

            yield* Effect.promise(() =>
                dashboard("PATCH", `/resources/${resourceId}`, { spec: edited }),
            );

            yield* stack.deploy(app({ spec: edited }));
            expect(yield* deploymentsOf(resourceId)).toHaveLength(2);

            yield* stack.destroy();
        }),
    { timeout: 60_000 },
);
