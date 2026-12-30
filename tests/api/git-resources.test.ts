import { createHmac, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call, ORPCError } from "@orpc/server";
import { createDb } from "@clowder/db";
import { openAdvisoryLock } from "@clowder/db/advisory-lock";
import { memberScopeCatalog, type MemberPermissions } from "@clowder/db/api-key-scopes";
import { relations } from "@clowder/db/relations";
import {
    clusters,
    deployments,
    environments,
    gitConnections,
    memberGrants,
    organization,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vite-plus/test";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Context } from "../../packages/api/src/context";
import * as git from "../../packages/api/src/git";
import { gitBlobId } from "../../packages/api/src/git";
import * as gitOAuth from "../../packages/api/src/git/oauth";
import * as gitProvider from "../../packages/api/src/git/provider";
import { decryptGitCredentials, encryptGitCredentials } from "../../packages/api/src/git/secrets";
import { GIT_POLL_LOCK, watchGitSources } from "../../packages/api/src/git/watch";
import { gitWebhookSecret, receiveGitWebhook } from "../../packages/api/src/git/webhook";
import { connectionsRouter } from "../../packages/api/src/routers/connections";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import {
    assertPushable,
    resolveComposePath,
    resolveGitSource,
    resolveManifestsPath,
} from "../../packages/api/src/routers/resources/git";
import { appCompose } from "@clowder/uncloud/build-spec";
import * as runtime from "@clowder/workflows/runtime";
import { insertUserWithOrganization } from "../users";

const revision = "a".repeat(40);

const nextRevision = "b".repeat(40);

// Tree id of the watched directory; the fake Git never changes it.
const tree = "c".repeat(40);

const rawSpec =
    '# Preserve this comment and quoting\nservices:\n  web:\n    image: "nginx:alpine"\n';

const draftSpec = rawSpec.replace("nginx:alpine", "nginx:stable");

const deployedSpec = rawSpec.replace("nginx:alpine", "nginx:1.27");

const pushed = {
    revision: nextRevision,
    message: "Deploy",
    blob: gitBlobId(draftSpec, nextRevision),
    tree,
};

const credentials = { username: "git-test-user", password: "git-test-token-never-return" };

const repositoryUrl = "https://example.com/team/app.git";

const genericAccount = {
    provider: "generic" as const,
    serverUrl: "https://example.com",
    credentials,
    repositories: [{ url: repositoryUrl, name: "team/app", defaultBranch: "main" }],
};

describe("Compose Git directory resolution", () => {
    it.each(["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"])(
        "resolves root and nested directories containing %s",
        (filename) => {
            expect(resolveComposePath(".", [filename])).toBe(filename);
            expect(resolveComposePath("deploy", [`deploy/${filename}`])).toBe(`deploy/${filename}`);
            expect(resolveComposePath("deploy/", [`deploy/${filename}`])).toBe(
                `deploy/${filename}`,
            );
        },
    );

    it("prefers standard Compose filenames in order, but honors an explicit file", () => {
        const files = ["docker-compose.yaml", "docker-compose.yml", "compose.yml", "compose.yaml"];

        for (let i = files.length - 1; i >= 0; i--) {
            expect(resolveComposePath(".", files.slice(0, i + 1))).toBe(files[i]);
        }

        expect(resolveComposePath("docker-compose.yaml", files)).toBe("docker-compose.yaml");
        expect(resolveComposePath("custom.yaml", ["custom.yaml"])).toBe("custom.yaml");
    });

    it("does not search unrelated directories or fall back for a missing explicit file", () => {
        for (const path of [".", "deploy", "missing.yaml"]) {
            expect(() => resolveComposePath(path, ["other/compose.yaml"])).toThrow(
                expect.objectContaining({ code: "NOT_FOUND" }),
            );
        }
    });

    it.each(["../deploy", "/deploy", "deploy/../other", ".git", "deploy\\file"])(
        "rejects unsafe directory %s",
        (path) => {
            expect(() => resolveComposePath(path, [])).toThrow(
                expect.objectContaining({ code: "BAD_REQUEST" }),
            );
        },
    );
});

describe("Git source resolution", () => {
    const files = ["compose.yaml", "Dockerfile", "api/Dockerfile", "web/src/index.ts"];

    it("deploys a Compose file before building, unless the path names the Dockerfile", () => {
        expect(resolveGitSource("./", files)).toEqual({ path: "compose.yaml", app: false });
        expect(resolveGitSource("./Dockerfile", files)).toEqual({
            path: "Dockerfile",
            app: true,
            dockerfile: true,
        });
        // A Compose file with another name stays one.
        expect(resolveGitSource("deploy/stack.compose", ["deploy/stack.compose"])).toEqual({
            path: "deploy/stack.compose",
            app: false,
        });
    });

    it("builds a directory without a Compose file, from its Dockerfile or with Railpack", () => {
        for (const path of ["api", "./api/", "web"])
            expect(resolveGitSource(path, files)).toEqual({
                path: path.replace(/^\.\/|\/$/gu, ""),
                app: true,
                dockerfile: false,
            });

        expect(resolveGitSource(".", ["package.json"])).toMatchObject({ path: ".", app: true });
    });

    it("leaves a bare . unresolved when Compose files sit deeper, unless the root has a Dockerfile", () => {
        const nested = ["README.md", "umami/compose.yaml"];

        expect(() => resolveGitSource(".", nested)).toThrow(
            expect.objectContaining({ code: "NOT_FOUND" }),
        );
        expect(resolveGitSource("./", nested)).toMatchObject({ path: ".", app: true });
        expect(resolveGitSource(".", [...nested, "Dockerfile"])).toMatchObject({
            path: ".",
            app: true,
        });
    });

    it("refuses a directory or file the repository doesn't have", () => {
        for (const path of ["missing", "missing.yaml", "web/src/index"])
            expect(() => resolveGitSource(path, files)).toThrow(
                expect.objectContaining({ code: "NOT_FOUND" }),
            );
    });
});

describe("Kubernetes manifests Git resolution", () => {
    const files = ["README.md", ".pre-commit-config.yaml", "app.yaml", "k8s/a.yml", "k8s/x/b.yaml"];

    it("resolves a YAML file, or a directory holding some", () => {
        expect(resolveManifestsPath("app.yaml", files)).toBe("app.yaml");
        expect(resolveManifestsPath("k8s/", files)).toBe("k8s");
        expect(resolveManifestsPath("k8s/x", files)).toBe("k8s/x");
        expect(resolveManifestsPath(".", files)).toBe(".");
    });

    it("names the expected files when there are none", () => {
        // Dotfiles and subdirectories don't count, and a file must be YAML.
        for (const [path, list] of [
            [".", [".pre-commit-config.yaml", "k8s/a.yml"]],
            ["README.md", files],
            ["missing", files],
        ] as const)
            expect(() => resolveManifestsPath(path, [...list])).toThrow(
                expect.objectContaining({
                    code: "NOT_FOUND",
                    message: expect.stringContaining(".yaml or .yml"),
                }),
            );

        expect(() => resolveManifestsPath("../k8s", files)).toThrow(
            expect.objectContaining({ code: "BAD_REQUEST" }),
        );
    });

    it("refuses to push edits to manifests read from a directory", () => {
        expect(() => assertPushable("manifests", "k8s")).toThrow(
            expect.objectContaining({ code: "BAD_REQUEST" }),
        );
        expect(() => assertPushable("manifests", ".")).toThrow();
        expect(() => assertPushable("manifests", "k8s/app.yaml")).not.toThrow();
        expect(() => assertPushable("compose", "compose")).not.toThrow();
    });
});

// Each suite gets its own database inside the shared test container.
describe("Git connections/resources (PostgreSQL)", () => {
    const databaseName = `clowder_git_test_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let pollDb: ReturnType<typeof createDb>;
    let databaseCreated = false;
    let ownerContext: Context;
    let adminContext: Context;
    let memberContext: Context;
    let foreignContext: Context;
    let organizationId: string;
    let foreignOrganizationId: string;
    let projectId: string;
    let resourceId: string;
    let connectionId: string;
    let foreignConnectionId: string;
    let foreignProjectId: string;
    let foreignResourceId: string;

    // Only the remote Git and provider calls are faked; validation, credential encryption,
    // authorization, and database I/O stay real. Every spy gets its behavior in beforeEach.
    const inspect = vi.spyOn(git, "inspectGitRemote");
    const reach = vi.spyOn(git, "reachGitRemote");
    const account = vi.spyOn(gitProvider, "getGitAccount");
    const discover = vi.spyOn(gitProvider, "listGitRepositories");
    const oauthProviders = vi.spyOn(gitOAuth, "getOrganizationGitOAuthProviders");
    const refresh = vi.spyOn(gitOAuth, "refreshGitOAuthCredentials");
    const list = vi.spyOn(git, "listGitFiles");
    const read = vi.spyOn(git, "readGitFile");
    const readSources = vi.spyOn(git, "readGitSources");
    const readFiles = vi.spyOn(git, "readGitFiles");
    const readFileResults = vi.spyOn(git, "readGitFileResults");
    const push = vi.spyOn(git, "pushGitFile");
    const head = vi.spyOn(git, "readGitHead");
    const pulls = vi.spyOn(gitProvider, "listGitPullRequests");
    const source = () => ({ connectionId, repositoryUrl, branch: "release", path: "deploy/" });

    const expectedSource = () => ({
        connectionId,
        repositoryUrl,
        branch: "release",
        path: "deploy/compose.yaml",
        revision,
    });

    const target = () => ({
        projectId,
        resourceId,
        expectedSpec: rawSpec,
        expectedSource: expectedSource(),
    });

    const pushInput = () => ({
        ...target(),
        spec: draftSpec,
        expectedSpec: rawSpec,
        expectedRevision: revision,
        message: "Update Compose",
    });

    const storedResource = async () =>
        (await db.select().from(resources).where(eq(resources.id, resourceId)))[0]!;

    const storedConnection = async () =>
        (await db.select().from(gitConnections).where(eq(gitConnections.id, connectionId)))[0]!;

    function expectNoCredentials<T>(value: T, encrypted?: string | null, ...secrets: string[]) {
        const serialized = JSON.stringify(value);

        for (const secret of [
            credentials.username,
            credentials.password,
            "encryptedCredentials",
            '"credentials"',
            encrypted,
            ...secrets,
        ]) {
            if (secret) expect(serialized).not.toContain(secret);
        }
    }

    function expectNoGitIO() {
        expect(inspect).not.toHaveBeenCalled();
        expect(account).not.toHaveBeenCalled();
        expect(discover).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(readFiles).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
    }

    beforeAll(async () => {
        if (!process.env.DATABASE_URL)
            throw new Error("Testcontainers setup must provide DATABASE_URL");
        vi.stubEnv("APP_SECRET", "git-integration-test-secret-at-least-32-bytes");
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        databaseCreated = true;
        const url = new URL(process.env.DATABASE_URL);
        url.pathname = `/${databaseName}`;
        // A nested root-DB transaction must fail promptly, not hang or borrow a second client.
        db = drizzle({
            connection: {
                connectionString: url.toString(),
                max: 1,
                connectionTimeoutMillis: 2_000,
            },
            relations,
        });
        // A poll holds a second connection for its lock.
        pollDb = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const contexts: Context[] = [];

        for (const role of ["owner", "admin", "member", "foreign"]) {
            const userId = randomUUID();
            const email = `${role}@example.test`;
            const ownOrganizationId = await insertUserWithOrganization(db, userId, role, email);

            if (role === "owner") organizationId = ownOrganizationId;

            if (role === "foreign") foreignOrganizationId = ownOrganizationId;

            const activeOrganizationId = role === "foreign" ? ownOrganizationId : organizationId;

            if (role === "admin" || role === "member") {
                await db.$client.query(
                    "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, $4, now())",
                    [randomUUID(), organizationId, userId, role],
                );
            }

            // SAFETY: router authorization only reads the identity and active organization.
            contexts.push({
                db,
                session: {
                    user: { id: userId, name: role, email },
                    session: { activeOrganizationId },
                },
            } as Context);
        }

        // SAFETY: the loop above creates exactly these four roles in this order.
        [ownerContext, adminContext, memberContext, foreignContext] = contexts as [
            Context,
            Context,
            Context,
            Context,
        ];
    }, 30_000);

    afterAll(async () => {
        vi.unstubAllEnvs();
        await db?.$client.end();
        await pollDb?.$client.end();

        if (admin) {
            try {
                if (databaseCreated) await admin.$client.query(`DROP DATABASE "${databaseName}"`);
            } finally {
                await admin.$client.end();
            }
        }
    });

    beforeEach(async () => {
        inspect.mockReset().mockResolvedValue({ defaultBranch: "main" });
        reach.mockReset().mockResolvedValue();
        account
            .mockReset()
            .mockResolvedValue({ id: "123", login: "test-account", name: "Test Account" });
        discover
            .mockReset()
            .mockResolvedValue({ repositories: genericAccount.repositories, truncated: false });
        oauthProviders.mockReset().mockResolvedValue([]);
        refresh.mockReset().mockImplementation(async (value) => value);
        list.mockReset().mockResolvedValue({ revision, files: ["deploy/compose.yaml"] });
        read.mockReset().mockImplementation(async (_repo, path) => ({
            revision,
            message: "Update Compose",
            path: path ?? ".",
            content: rawSpec,
            blob: gitBlobId(rawSpec, revision),
            tree,
        }));
        readFiles
            .mockReset()
            .mockImplementation(async (_repo, paths) =>
                Object.fromEntries(paths.map((path) => [path, `contents of ${path}`])),
            );
        // The watcher reads all config files from one fetch; here each goes through `readFiles`.
        readFileResults.mockReset().mockImplementation(
            async (repo, paths, commit) =>
                new Map(
                    await Promise.all(
                        paths.map((path) =>
                            readFiles(repo, [path], commit).then(
                                (files): [string, string | Error] => [path, files[path]!],
                                (error: Error): [string, string | Error] => [path, error],
                            ),
                        ),
                    ),
                ),
        );
        push.mockReset().mockResolvedValue(pushed);
        head.mockReset().mockResolvedValue(revision);
        pulls.mockReset().mockResolvedValue([]);
        // The watcher reads every source from one fetch; here each read goes through `read`.
        readSources
            .mockReset()
            .mockImplementation(async (repo, sources) =>
                Promise.all(sources.map(({ path, watchPath }) => read(repo, path, watchPath))),
            );

        for (const context of [adminContext, foreignContext]) {
            const clusterId = randomUUID();
            const project = randomUUID();
            const resource = randomUUID();

            const connection = await call(
                connectionsRouter.create,
                {
                    name: "Repository",
                    ...genericAccount,
                },
                { context },
            );

            await db.insert(clusters).values({
                id: clusterId,
                name: "Git test",
                sidecarUrl: "http://sidecar.test",
                sidecarToken: "unused",
                organizationId: context.session!.session.activeOrganizationId!,
            });
            await db.insert(projects).values({ id: project, clusterId, name: "Git test" });
            await db.insert(resources).values({
                id: resource,
                projectId: project,
                environmentId: project,
                name: "Compose",
                type: "compose",
                draftSpec: rawSpec,
                spec: deployedSpec,
                settings: { env: "KEEP=value", prefixNames: false },
                gitConnectionId: connection.id,
                gitSource: {
                    repositoryUrl,
                    branch: "release",
                    path: "deploy/compose.yaml",
                    revision,
                    message: "Update Compose",
                    blob: gitBlobId(rawSpec, revision),
                    tree,
                    autoDeploy: false,
                    watchPath: "deploy",
                },
            });

            if (context === adminContext) {
                projectId = project;
                resourceId = resource;
                connectionId = connection.id;
            } else {
                foreignProjectId = project;
                foreignResourceId = resource;
                foreignConnectionId = connection.id;
            }
        }

        vi.clearAllMocks();
    });

    it("lists only the active organization's connections without credentials", async () => {
        const stored = await storedConnection();
        expect(stored.organizationId).toBe(organizationId);
        expect(stored.encryptedCredentials).toMatch(/^v1\./);
        expect(stored.encryptedCredentials).not.toContain(credentials.password);

        for (const context of [ownerContext, adminContext, memberContext]) {
            const result = await call(connectionsRouter.list, undefined, { context });
            expect(result.connections.some((connection) => connection.id === connectionId)).toBe(
                true,
            );
            expect(
                result.connections.some((connection) => connection.id === foreignConnectionId),
            ).toBe(false);

            for (const connection of result.connections) {
                expect(connection).not.toHaveProperty("organizationId");
                expect(connection).not.toHaveProperty("url");
                expect(connection).not.toHaveProperty("branch");
            }

            expect(
                result.connections.find((connection) => connection.id === connectionId)
                    ?.hasCredentials,
            ).toBe(true);
            expectNoCredentials(result, stored.encryptedCredentials);
        }

        expectNoGitIO();
    });

    describe("what a connection's page shows", () => {
        const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

        async function deploy(
            trigger: "manual" | "webhook" | "poll",
            createdAt: Date,
            values: Partial<typeof deployments.$inferInsert> = {},
        ) {
            const id = randomUUID();
            const [project] = await db.select().from(projects).where(eq(projects.id, projectId));

            await db.insert(deployments).values({
                id,
                clusterId: project!.clusterId,
                resourceId,
                name: "DeployResource",
                status: "ready",
                jobId: id,
                metadata: {
                    source: "git",
                    trigger,
                    commit: { sha: revision, message: `Deployed by ${trigger}` },
                    git: {
                        connectionId,
                        repositoryUrl,
                        branch: "release",
                        path: "deploy/compose.yaml",
                        revision,
                    },
                },
                createdAt,
                ...values,
            });
        }

        const listed = async (context: Context) =>
            (await call(connectionsRouter.listResources, undefined, { context })).find(
                ({ id }) => id === resourceId,
            );

        /** Runs `use` while every member has only these permissions. */
        async function withPermissions(permissions: MemberPermissions, use: () => Promise<void>) {
            const all = await db.select().from(memberGrants);

            try {
                await db.update(memberGrants).set({ permissions });
                await use();
            } finally {
                for (const { id, permissions } of all)
                    await db
                        .update(memberGrants)
                        .set({ permissions })
                        .where(eq(memberGrants.id, id));
            }
        }

        it("tells a refused sign-in from a server that doesn't answer", async () => {
            const check = (context = memberContext) =>
                call(connectionsRouter.check, { connectionId }, { context });

            await expect(check()).resolves.toEqual({ status: "works" });
            expect(reach).toHaveBeenLastCalledWith({ url: repositoryUrl, credentials });
            // Listing every repository is what this is meant to save.
            expect(discover).not.toHaveBeenCalled();

            reach.mockRejectedValueOnce(new ORPCError("BAD_GATEWAY"));
            await expect(check()).resolves.toEqual({ status: "unreachable" });

            // A repository that was deleted says nothing about the others.
            const [{ repositories }] = (await db
                .select({ repositories: gitConnections.repositories })
                .from(gitConnections)
                .where(eq(gitConnections.id, connectionId))) as [
                Pick<typeof gitConnections.$inferSelect, "repositories">,
            ];

            const other = repositoryUrl.replace(/[^/]+$/u, "other.git");
            await db
                .update(gitConnections)
                .set({
                    repositories: [...repositories, { ...repositories[0]!, url: other }],
                })
                .where(eq(gitConnections.id, connectionId));
            reach.mockRejectedValueOnce(new ORPCError("BAD_GATEWAY"));
            await expect(check()).resolves.toEqual({ status: "works" });
            expect(reach).toHaveBeenLastCalledWith({ url: other, credentials });

            await db
                .update(gitConnections)
                .set({ provider: "forgejo" })
                .where(eq(gitConnections.id, connectionId));
            await expect(check()).resolves.toEqual({ status: "works" });
            account.mockRejectedValueOnce(new ORPCError("BAD_REQUEST"));
            await expect(check()).resolves.toEqual({ status: "refused" });

            await expect(check(foreignContext)).rejects.toMatchObject({ code: "NOT_FOUND" });

            // Renewing an OAuth token fails with the same error for both, so what caused it counts.
            const provider = {
                id: "app",
                name: "Forgejo",
                provider: "forgejo" as const,
                serverUrl: new URL(repositoryUrl).origin,
                clientId: "client",
                clientSecret: "secret",
            };

            oauthProviders.mockResolvedValue([provider]);
            await db
                .update(gitConnections)
                .set({
                    authType: "oauth",
                    serverUrl: provider.serverUrl,
                    encryptedCredentials: encryptGitCredentials(
                        { password: "old", oauthProviderId: "app", refreshToken: "refresh" },
                        { organizationId, connectionId },
                    ),
                })
                .where(eq(gitConnections.id, connectionId));

            for (const [code, status] of [
                ["BAD_GATEWAY", "unreachable"],
                ["BAD_REQUEST", "refused"],
            ] as const) {
                refresh.mockRejectedValueOnce(
                    new gitOAuth.GitOAuthError("token_exchange_failed", undefined, {
                        cause: new ORPCError(code),
                    }),
                );
                await expect(check()).resolves.toEqual({ status });
            }

            refresh.mockRejectedValueOnce(new gitOAuth.GitOAuthError("invalid_token"));
            await expect(check()).resolves.toEqual({ status: "refused" });
        });

        it("lists what deploys from it", async () => {
            await expect(listed(ownerContext)).resolves.toMatchObject({
                name: "Compose",
                connectionId,
                projectId,
                repositoryUrl,
                branch: "release",
                path: "deploy/compose.yaml",
                autoDeploy: false,
                lastDeploy: null,
            });

            const { gitSource } = await storedResource();
            await db
                .update(resources)
                .set({ gitSource: { ...gitSource!, autoDeploy: true } })
                .where(eq(resources.id, resourceId));
            await deploy("webhook", minutesAgo(50), { status: "failed", error: "TOKEN=hunter2" });

            await expect(listed(ownerContext)).resolves.toMatchObject({
                autoDeploy: true,
                lastDeploy: { status: "failed", error: "TOKEN=hunter2", commit: { sha: revision } },
            });

            const { resources: actions, ...rest } = memberScopeCatalog;

            // The error may quote a value.
            await withPermissions(
                { ...rest, resources: actions.filter((action) => action !== "secrets") },
                () =>
                    expect(listed(memberContext)).resolves.toMatchObject({
                        lastDeploy: { status: "failed", error: "(hidden)" },
                    }),
            );

            // Seeing the connection isn't seeing the projects that use it, only that something does.
            await withPermissions(rest, async () => {
                await expect(listed(memberContext)).resolves.toBeUndefined();
                await expect(
                    call(
                        connectionsRouter.getActivity,
                        { connectionId },
                        { context: memberContext },
                    ),
                ).resolves.toMatchObject({ deploys: [] });

                const { connections } = await call(connectionsRouter.list, undefined, {
                    context: memberContext,
                });

                expect(connections.find(({ id }) => id === connectionId)).toMatchObject({
                    resources: 1,
                });
            });

            await deploy("poll", minutesAgo(20));
            await expect(listed(ownerContext)).resolves.toMatchObject({
                lastDeploy: { status: "ready", commit: { message: "Deployed by poll" } },
            });

            await expect(listed(foreignContext)).resolves.toBeUndefined();
        });

        it("counts deployments and previews of what the caller may see", async () => {
            const activity = (context = ownerContext) =>
                call(connectionsRouter.getActivity, { connectionId }, { context });

            await deploy("webhook", minutesAgo(0));
            await deploy("webhook", minutesAgo(0), { status: "failed" });
            await deploy("webhook", minutesAgo(0), { status: "cancelled" });
            await deploy("webhook", minutesAgo(60 * 24 * 3));
            await deploy("webhook", minutesAgo(60 * 24 * 9));

            const { deploys, previews } = await activity();

            expect(previews).toBe(0);
            expect(deploys.reduce((sum, { count }) => sum + count, 0)).toBe(3);
            expect(deploys.reduce((sum, { failed }) => sum + failed, 0)).toBe(1);
            expect(deploys.every(({ at }) => at.getTime() % (15 * 60_000) === 0)).toBe(true);
            expect(new Set(deploys.map((row) => row.repositoryUrl))).toEqual(
                new Set([repositoryUrl]),
            );

            // A pull request's copy counts as a preview, not as another resource.
            await db.insert(environments).values({
                id: randomUUID(),
                projectId,
                name: "pr-7",
                pullRequest: { connectionId, repositoryUrl, number: "7" },
            });
            await expect(activity()).resolves.toMatchObject({ previews: 1 });
            await expect(activity(foreignContext)).resolves.toEqual({ deploys: [], previews: 0 });

            const { environments: _environments, ...rest } = memberScopeCatalog;

            await withPermissions(rest, () =>
                expect(activity(memberContext)).resolves.toMatchObject({ previews: 0 }),
            );

            // They stay with the repository they were deployed from, even once it's detached.
            await db
                .update(resources)
                .set({ gitConnectionId: null, gitSource: null })
                .where(eq(resources.id, resourceId));
            await expect(activity()).resolves.toMatchObject({ deploys });
        });
    });

    it("allows admin create/update, preserves omitted credentials, and explicitly clears them", async () => {
        const created = await call(
            connectionsRouter.create,
            { name: "New", ...genericAccount },
            { context: adminContext },
        );

        expect(created.hasCredentials).toBe(true);
        expectNoCredentials(created);
        const before = await storedConnection();

        const updated = await call(
            connectionsRouter.update,
            { connectionId, name: "Renamed" },
            { context: adminContext },
        );

        expect(updated).toMatchObject({
            name: "Renamed",
            provider: "generic",
            serverUrl: genericAccount.serverUrl,
            authType: "token",
            account: null,
            repositories: genericAccount.repositories,
            hasCredentials: true,
        });
        expect(inspect).toHaveBeenLastCalledWith({
            url: repositoryUrl,
            credentials,
        });
        const scope = { organizationId, connectionId };
        expect(
            decryptGitCredentials((await storedConnection()).encryptedCredentials!, scope),
        ).toEqual(decryptGitCredentials(before.encryptedCredentials!, scope));
        expectNoCredentials(updated, before.encryptedCredentials);

        const cleared = await call(
            connectionsRouter.update,
            { connectionId, name: "Public", credentials: {} },
            { context: ownerContext },
        );

        expect(cleared.hasCredentials).toBe(false);
        expect((await storedConnection()).encryptedCredentials).toBeNull();
        expect(inspect).toHaveBeenLastCalledWith({
            url: repositoryUrl,
            credentials: {},
        });
    });

    it("tests generic server access without writing and discovers the remote default branch on create/update", async () => {
        const before = await db.select().from(gitConnections);

        const input = {
            ...genericAccount,
            repositories: [{ ...genericAccount.repositories[0]!, defaultBranch: "old-default" }],
        };

        expect(
            await call(connectionsRouter.testConnection, input, { context: adminContext }),
        ).toEqual({ account: null, repositoryCount: 1, truncated: false });
        expect(
            await call(
                connectionsRouter.testConnection,
                { connectionId },
                { context: adminContext },
            ),
        ).toEqual({ account: null, repositoryCount: 1, truncated: false });
        expect(await db.select().from(gitConnections)).toEqual(before);

        const created = await call(
            connectionsRouter.create,
            { name: "Probe", ...input },
            { context: adminContext },
        );

        const updated = await call(
            connectionsRouter.update,
            {
                connectionId,
                name: "Probe",
                repositories: input.repositories,
            },
            { context: adminContext },
        );

        for (const result of [created, updated]) {
            expect(result.repositories).toEqual(genericAccount.repositories);
            expectNoCredentials(result);
        }

        expect(inspect).toHaveBeenCalledTimes(4);

        for (const args of inspect.mock.calls)
            expect(args).toEqual([{ url: repositoryUrl, credentials }]);
        expect(list).not.toHaveBeenCalled();
    });

    it.each([
        "https://rogue.example/team/app.git",
        "https://example.com:8443/team/app.git",
        "ssh://example.com/team/app.git",
        "https://example.com/team-other/app.git",
        "https://example.com/team/../other/app.git",
        "https://example.com/team/%2e%2e/other/app.git",
    ])("rejects a generic repository outside its server scope: %s", async (url) => {
        const before = await db.select().from(gitConnections);

        const input = {
            ...genericAccount,
            serverUrl: "https://example.com/team",
            repositories: [{ url, name: "team/app", defaultBranch: "main" }],
        };

        await expect(
            call(connectionsRouter.testConnection, input, { context: adminContext }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
            call(connectionsRouter.create, { name: "Unsafe", ...input }, { context: adminContext }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await db.select().from(gitConnections)).toEqual(before);
        expectNoGitIO();
    });

    it.each([
        { kind: "missing", repositories: [] },
        {
            kind: "duplicate",
            repositories: [genericAccount.repositories[0]!, genericAccount.repositories[0]!],
        },
    ])("rejects $kind generic repositories", async ({ repositories }) => {
        await expect(
            call(
                connectionsRouter.create,
                {
                    ...genericAccount,
                    name: "Invalid",
                    repositories,
                },
                { context: adminContext },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expectNoGitIO();
    });

    it("accepts a generic server path prefix but not an unregistered repository on that server", async () => {
        const created = await call(
            connectionsRouter.create,
            {
                ...genericAccount,
                name: "Scoped",
                serverUrl: "https://example.com/team/",
            },
            { context: adminContext },
        );

        expect(created.serverUrl).toBe("https://example.com/team");
        expect(
            await call(
                connectionsRouter.getRepositories,
                { connectionId: created.id },
                { context: memberContext },
            ),
        ).toEqual({ repositories: genericAccount.repositories, truncated: false });
        vi.clearAllMocks();
        await expect(
            call(
                connectionsRouter.readFile,
                {
                    connectionId: created.id,
                    repositoryUrl: "https://example.com/team/unregistered.git",
                    branch: "main",
                    path: "compose.yaml",
                },
                { context: memberContext },
            ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expectNoGitIO();
    });

    it.each([
        "https://127.0.0.1",
        "https://169.254.169.254",
        "https://example.com/team/../other",
        "https://example.com/team%2fother",
        "https://example.com?token=secret",
        "http://example.com",
    ])("validates generic server URL before probing: %s", async (serverUrl) => {
        await expect(
            call(
                connectionsRouter.testConnection,
                {
                    ...genericAccount,
                    serverUrl,
                },
                { context: adminContext },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expectNoGitIO();
    });

    describe.each(["github", "forgejo"] as const)("%s accounts", (provider) => {
        const serverUrl = provider === "github" ? "https://github.com" : "https://example.com/git";

        const repositories = [
            { url: `${serverUrl}/team/app.git`, name: "team/app", defaultBranch: "main" },
        ];

        const input = { provider, serverUrl, credentials: { password: credentials.password } };
        const identity = { id: "123", login: "test-account", name: "Test Account" };

        const gitCredentials = {
            password: credentials.password,
            username: provider === "github" ? "x-access-token" : identity.login,
        };

        beforeEach(() => {
            discover.mockResolvedValue({ repositories, truncated: false });
        });

        it.each([
            {},
            { username: "no-token" },
            { password: credentials.password, privateKey: "private-key" },
            { password: credentials.password, knownHosts: "known-hosts" },
        ])(
            "rejects missing tokens or SSH credentials before account API calls: %j",
            async (invalidCredentials) => {
                const before = await db.select().from(gitConnections);
                await expect(
                    call(
                        connectionsRouter.create,
                        {
                            ...input,
                            name: "Invalid",
                            credentials: invalidCredentials,
                        },
                        { context: adminContext },
                    ),
                ).rejects.toMatchObject({ code: "BAD_REQUEST" });
                expect(await db.select().from(gitConnections)).toEqual(before);
                expectNoGitIO();
            },
        );

        it.each([
            "https://127.0.0.1",
            "http://example.com",
            "https://user:secret@example.com",
            "https://example.com/git/../other",
        ])(
            "validates provider server URLs before account API calls: %s",
            async (invalidServerUrl) => {
                await expect(
                    call(
                        connectionsRouter.testConnection,
                        {
                            ...input,
                            serverUrl: invalidServerUrl,
                        },
                        { context: adminContext },
                    ),
                ).rejects.toMatchObject({ code: "BAD_REQUEST" });
                expectNoGitIO();
            },
        );

        it("creates with only an account token, returns account metadata, and tests without writes", async () => {
            const before = await db.select().from(gitConnections);

            const result = await call(connectionsRouter.testConnection, input, {
                context: adminContext,
            });

            expect(result).toEqual({ account: identity, repositoryCount: 1, truncated: false });
            expect(await db.select().from(gitConnections)).toEqual(before);

            const created = await call(
                connectionsRouter.create,
                { name: "Account", ...input },
                { context: adminContext },
            );

            expect(created).toMatchObject({
                provider,
                serverUrl,
                authType: "token",
                account: identity,
                repositories: [],
                hasCredentials: true,
            });
            expect(created).not.toHaveProperty("url");
            expect(created).not.toHaveProperty("branch");

            const [stored] = await db
                .select()
                .from(gitConnections)
                .where(eq(gitConnections.id, created.id));

            expect(
                decryptGitCredentials(stored!.encryptedCredentials!, {
                    organizationId,
                    connectionId: created.id,
                }),
            ).toEqual(gitCredentials);

            const tested = await call(
                connectionsRouter.testConnection,
                { connectionId: created.id },
                { context: adminContext },
            );

            expect(tested).toEqual(result);
            expect(
                (
                    await db.select().from(gitConnections).where(eq(gitConnections.id, created.id))
                )[0],
            ).toEqual(stored);

            const listed = await call(connectionsRouter.list, undefined, {
                context: memberContext,
            });

            expect(listed.connections).toContainEqual({ ...created, resources: 0 });
            expectNoCredentials({ created, tested, listed }, stored!.encryptedCredentials);
            expect(account).toHaveBeenLastCalledWith({
                provider,
                serverUrl,
                token: credentials.password,
            });
            expect(discover).toHaveBeenLastCalledWith({
                provider,
                serverUrl,
                token: credentials.password,
            });
            expect(inspect).not.toHaveBeenCalled();
            expect(list).not.toHaveBeenCalled();
        });

        it("discovers current repositories per organization and uses the selected repository and branch", async () => {
            const own = await call(
                connectionsRouter.create,
                { name: "Own", ...input },
                { context: adminContext },
            );

            const foreignToken = "foreign-account-token-never-return";

            const foreign = await call(
                connectionsRouter.create,
                {
                    name: "Foreign",
                    ...input,
                    credentials: { password: foreignToken },
                },
                { context: foreignContext },
            );

            const foreignRepositories = [
                {
                    url: `${serverUrl}/foreign/private.git`,
                    name: "foreign/private",
                    defaultBranch: "production",
                },
            ];

            discover.mockImplementation(async ({ token }) => ({
                repositories: token === foreignToken ? foreignRepositories : repositories,
                truncated: false,
            }));
            vi.clearAllMocks();

            for (const [context, connection, expected, token] of [
                [memberContext, own, repositories, credentials.password],
                [foreignContext, foreign, foreignRepositories, foreignToken],
            ] as const) {
                const result = await call(
                    connectionsRouter.getRepositories,
                    { connectionId: connection.id },
                    { context },
                );

                expect(result).toEqual({ repositories: expected, truncated: false });
                expect(discover).toHaveBeenLastCalledWith({ provider, serverUrl, token });
                expectNoCredentials(result, null, foreignToken);
            }

            const selection = {
                connectionId: own.id,
                repositoryUrl: repositories[0]!.url,
                branch: "release",
            };

            await call(connectionsRouter.listFiles, selection, { context: memberContext });
            await call(
                connectionsRouter.readFile,
                { ...selection, path: "compose.yaml" },
                { context: memberContext },
            );
            await call(
                connectionsRouter.pushFile,
                {
                    ...selection,
                    path: "compose.yaml",
                    content: draftSpec,
                    expectedRevision: revision,
                    message: "Update",
                },
                { context: adminContext },
            );

            const repo = {
                url: selection.repositoryUrl,
                branch: "release",
                credentials: gitCredentials,
            };

            expect(list).toHaveBeenCalledExactlyOnceWith(repo);
            expect(read).toHaveBeenCalledExactlyOnceWith(repo, "compose.yaml");
            expect(push).toHaveBeenCalledExactlyOnceWith(
                repo,
                expect.objectContaining({ expectedRevision: revision }),
            );
            discover.mockResolvedValue({ repositories: [], truncated: false });
            read.mockClear();
            await expect(
                call(
                    connectionsRouter.readFile,
                    { ...selection, path: "compose.yaml" },
                    { context: memberContext },
                ),
            ).rejects.toMatchObject({ code: "NOT_FOUND" });
            expect(read).not.toHaveBeenCalled();
        });

        it("never sends the token to an unlisted or rogue repository URL", async () => {
            const created = await call(
                connectionsRouter.create,
                { name: "Account", ...input },
                { context: adminContext },
            );

            vi.clearAllMocks();

            for (const url of [
                "https://rogue.example/team/app.git",
                `${serverUrl}/private/unlisted.git`,
            ]) {
                const selection = {
                    connectionId: created.id,
                    repositoryUrl: url,
                    branch: "main",
                };

                const attempts = [
                    () =>
                        call(connectionsRouter.listFiles, selection, {
                            context: memberContext,
                        }),
                    () =>
                        call(
                            connectionsRouter.readFile,
                            { ...selection, path: "compose.yaml" },
                            { context: memberContext },
                        ),
                    () =>
                        call(
                            connectionsRouter.pushFile,
                            {
                                ...selection,
                                path: "compose.yaml",
                                content: rawSpec,
                                expectedRevision: revision,
                                message: "Unsafe",
                            },
                            { context: adminContext },
                        ),
                    () =>
                        call(
                            resourcesRouter.createResource,
                            { projectId, name: "Unsafe", git: { ...selection, path: "." } },
                            { context: memberContext },
                        ),
                    () =>
                        call(
                            resourcesRouter.setGitSource,
                            { ...target(), ...selection, path: "." },
                            { context: memberContext },
                        ),
                ];

                const before = await db.select().from(resources);

                for (const attempt of attempts) {
                    const error = await attempt().catch((cause: unknown) => cause);
                    expect(error).toMatchObject({ code: "NOT_FOUND" });
                    expectNoCredentials(error);
                }

                expect(await db.select().from(resources)).toEqual(before);
            }

            for (const args of discover.mock.calls)
                expect(args).toEqual([{ provider, serverUrl, token: credentials.password }]);
            expect(account).not.toHaveBeenCalled();
            expect(inspect).not.toHaveBeenCalled();
            expect(list).not.toHaveBeenCalled();
            expect(read).not.toHaveBeenCalled();
            expect(push).not.toHaveBeenCalled();
        });

        it("hides foreign accounts from all account and file operations before provider I/O", async () => {
            const created = await call(
                connectionsRouter.create,
                { name: "Foreign", ...input },
                { context: foreignContext },
            );

            const before = await db.select().from(gitConnections);
            vi.clearAllMocks();
            const context = adminContext;
            const id = { connectionId: created.id };
            const selection = { ...id, repositoryUrl: repositories[0]!.url, branch: "main" };

            const attempts = [
                () => call(connectionsRouter.testConnection, id, { context }),
                () => call(connectionsRouter.getRepositories, id, { context }),
                () => call(connectionsRouter.update, { ...id, name: "Forbidden" }, { context }),
                () => call(connectionsRouter.delete, id, { context }),
                () => call(connectionsRouter.listFiles, selection, { context }),
                () =>
                    call(
                        connectionsRouter.readFile,
                        { ...selection, path: "compose.yaml" },
                        { context },
                    ),
                () =>
                    call(
                        connectionsRouter.pushFile,
                        {
                            ...selection,
                            path: "compose.yaml",
                            content: rawSpec,
                            expectedRevision: revision,
                            message: "Forbidden",
                        },
                        { context },
                    ),
            ];

            for (const attempt of attempts)
                await expect(attempt()).rejects.toMatchObject({ code: "NOT_FOUND" });
            expect(await db.select().from(gitConnections)).toEqual(before);
            expectNoGitIO();
        });

        it("keeps existing credentials when omitted and rolls back failed token verification", async () => {
            const created = await call(
                connectionsRouter.create,
                { name: "Account", ...input },
                { context: adminContext },
            );

            const scope = { organizationId, connectionId: created.id };

            const updated = await call(
                connectionsRouter.update,
                { connectionId: created.id, name: "Renamed" },
                { context: adminContext },
            );

            const [stored] = await db
                .select()
                .from(gitConnections)
                .where(eq(gitConnections.id, created.id));

            expect(decryptGitCredentials(stored!.encryptedCredentials!, scope)).toEqual(
                gitCredentials,
            );
            expectNoCredentials(updated, stored!.encryptedCredentials);
            account.mockRejectedValue(
                new ORPCError("BAD_GATEWAY", { message: "Account verification failed" }),
            );
            const before = await db.select().from(gitConnections);
            await expect(
                call(
                    connectionsRouter.create,
                    { name: "Failed", ...input },
                    { context: adminContext },
                ),
            ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
            await expect(
                call(
                    connectionsRouter.update,
                    {
                        connectionId: created.id,
                        name: "Failed",
                        credentials: { password: "replacement" },
                    },
                    { context: adminContext },
                ),
            ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
            expect(await db.select().from(gitConnections)).toEqual(before);
        });

        describe("OAuth refresh", () => {
            const configuration = {
                id: "test-oauth",
                name: "Test OAuth",
                provider,
                serverUrl,
                clientId: "client-id",
                clientSecret: "client-secret-never-return",
            };

            const oauthCredentials = {
                ...gitCredentials,
                oauthProviderId: configuration.id,
                refreshToken: "refresh-token-never-return",
                expiresAt: "2020-01-01T00:00:00.000Z",
            };

            const refreshed = {
                ...oauthCredentials,
                password: "refreshed-token-never-return",
                refreshToken: "rotated-refresh-token-never-return",
                expiresAt: "2099-01-01T00:00:00.000Z",
            };

            let oauthConnectionId: string;

            beforeEach(async () => {
                const created = await call(
                    connectionsRouter.create,
                    { name: "OAuth", ...input },
                    { context: adminContext },
                );

                oauthConnectionId = created.id;
                await db
                    .update(gitConnections)
                    .set({
                        authType: "oauth",
                        encryptedCredentials: encryptGitCredentials(oauthCredentials, {
                            organizationId,
                            connectionId: oauthConnectionId,
                        }),
                    })
                    .where(eq(gitConnections.id, oauthConnectionId));
                oauthProviders.mockResolvedValue([configuration]);
                refresh.mockResolvedValue(refreshed);
                vi.clearAllMocks();
            });

            it("refreshes only the matching configured account and persists scoped, encrypted credentials", async () => {
                const result = await call(
                    connectionsRouter.getRepositories,
                    { connectionId: oauthConnectionId },
                    { context: memberContext },
                );

                expect(refresh).toHaveBeenCalledExactlyOnceWith(oauthCredentials, [configuration]);
                expect(discover).toHaveBeenCalledExactlyOnceWith({
                    provider,
                    serverUrl,
                    token: refreshed.password,
                });

                const [stored] = await db
                    .select()
                    .from(gitConnections)
                    .where(eq(gitConnections.id, oauthConnectionId));

                expect(stored!.authType).toBe("oauth");
                expect(
                    decryptGitCredentials(stored!.encryptedCredentials!, {
                        organizationId,
                        connectionId: oauthConnectionId,
                    }),
                ).toEqual(refreshed);
                expect(() =>
                    decryptGitCredentials(stored!.encryptedCredentials!, {
                        organizationId: foreignOrganizationId,
                        connectionId: oauthConnectionId,
                    }),
                ).toThrow("Unable to decrypt Git credentials");

                const listed = await call(connectionsRouter.list, undefined, {
                    context: memberContext,
                });

                expectNoCredentials(
                    { result, listed },
                    stored!.encryptedCredentials,
                    configuration.clientSecret,
                    oauthCredentials.refreshToken,
                    refreshed.password,
                    refreshed.refreshToken,
                );
            });

            it("does not rewrite credentials when OAuth refresh returns the existing credentials", async () => {
                refresh.mockImplementation(async (value) => value);

                const [before] = await db
                    .select()
                    .from(gitConnections)
                    .where(eq(gitConnections.id, oauthConnectionId));

                await call(
                    connectionsRouter.getRepositories,
                    { connectionId: oauthConnectionId },
                    { context: memberContext },
                );
                expect(refresh).toHaveBeenCalledExactlyOnceWith(oauthCredentials, [configuration]);
                expect(discover).toHaveBeenCalledExactlyOnceWith({
                    provider,
                    serverUrl,
                    token: oauthCredentials.password,
                });
                expect(
                    (
                        await db
                            .select()
                            .from(gitConnections)
                            .where(eq(gitConnections.id, oauthConnectionId))
                    )[0],
                ).toEqual(before);
            });

            it("preserves credentials when the OAuth refresh itself fails", async () => {
                refresh.mockRejectedValueOnce(
                    new ORPCError("BAD_GATEWAY", { message: "Refresh failed" }),
                );

                const [before] = await db
                    .select()
                    .from(gitConnections)
                    .where(eq(gitConnections.id, oauthConnectionId));

                await expect(
                    call(
                        connectionsRouter.getRepositories,
                        { connectionId: oauthConnectionId },
                        { context: memberContext },
                    ),
                ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
                expect(
                    (
                        await db
                            .select()
                            .from(gitConnections)
                            .where(eq(gitConnections.id, oauthConnectionId))
                    )[0],
                ).toEqual(before);
                expect(discover).not.toHaveBeenCalled();
            });

            it("retains rotated OAuth credentials even when subsequent repository discovery fails", async () => {
                discover.mockRejectedValueOnce(
                    new ORPCError("BAD_GATEWAY", { message: "Discovery unavailable" }),
                );
                await expect(
                    call(
                        connectionsRouter.getRepositories,
                        { connectionId: oauthConnectionId },
                        { context: memberContext },
                    ),
                ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
                expect(refresh).toHaveBeenCalledExactlyOnceWith(oauthCredentials, [configuration]);

                const [stored] = await db
                    .select()
                    .from(gitConnections)
                    .where(eq(gitConnections.id, oauthConnectionId));

                // The provider has already rotated the refresh token; rolling it back loses access.
                expect(
                    decryptGitCredentials(stored!.encryptedCredentials!, {
                        organizationId,
                        connectionId: oauthConnectionId,
                    }),
                ).toEqual(refreshed);
            });

            describe.each(["create", "attach", "pull", "push"] as const)(
                "%s resource with a single-connection pool",
                (action) => {
                    const selection = () => ({
                        connectionId: oauthConnectionId,
                        repositoryUrl: repositories[0]!.url,
                        branch: "release",
                        path: "deploy/compose.yaml",
                    });

                    const snapshot = () => ({
                        ...target(),
                        expectedSource: { ...selection(), revision },
                    });

                    const storedAccount = async () =>
                        (
                            await db
                                .select()
                                .from(gitConnections)
                                .where(eq(gitConnections.id, oauthConnectionId))
                        )[0]!;

                    function operate(expected = snapshot()) {
                        const context = action === "push" ? adminContext : memberContext;

                        switch (action) {
                            case "create":
                                return call(
                                    resourcesRouter.createResource,
                                    {
                                        projectId,
                                        name: "OAuth import",
                                        git: selection(),
                                    },
                                    { context },
                                );
                            case "attach":
                                return call(
                                    resourcesRouter.setGitSource,
                                    {
                                        ...expected,
                                        ...selection(),
                                    },
                                    { context },
                                );
                            case "pull":
                                return call(resourcesRouter.pullGitSource, expected, {
                                    context,
                                });
                            case "push":
                                return call(
                                    resourcesRouter.pushGitSource,
                                    {
                                        ...expected,
                                        spec: draftSpec,
                                        expectedRevision: revision,
                                        message: "OAuth push",
                                    },
                                    { context },
                                );
                        }
                    }

                    beforeEach(async () => {
                        await db
                            .update(resources)
                            .set({
                                gitConnectionId: oauthConnectionId,
                                gitSource: {
                                    repositoryUrl: repositories[0]!.url,
                                    branch: "release",
                                    path: "deploy/compose.yaml",
                                    revision,
                                    message: "Update Compose",
                                    blob: gitBlobId(rawSpec, revision),
                                    tree,
                                    autoDeploy: false,
                                    watchPath: "deploy",
                                },
                            })
                            .where(eq(resources.id, resourceId));
                    });

                    it("commits refreshed credentials before resource work without exhausting the pool", async () => {
                        expect(db.$client.options.max).toBe(1);
                        const before = await storedResource();
                        // This root-DB read also proves discovery runs outside either transaction.
                        discover.mockImplementationOnce(async () => {
                            expect(
                                decryptGitCredentials(
                                    (await storedAccount()).encryptedCredentials!,
                                    {
                                        organizationId,
                                        connectionId: oauthConnectionId,
                                    },
                                ),
                            ).toEqual(refreshed);

                            return { repositories, truncated: false };
                        });
                        read.mockImplementation(async (_repo, path) => ({
                            revision: nextRevision,
                            message: "Update Compose",
                            path: path ?? ".",
                            content: draftSpec,
                            blob: gitBlobId(draftSpec, nextRevision),
                            tree,
                        }));
                        const result = await operate();
                        expect(result).toMatchObject({
                            projectId,
                            draftSpec,
                            spec: action === "create" ? null : deployedSpec,
                            gitConnectionId: oauthConnectionId,
                            gitSource: {
                                ...before.gitSource,
                                revision: nextRevision,
                                message: action === "push" ? pushed.message : "Update Compose",
                                blob: gitBlobId(draftSpec, nextRevision),
                            },
                        });

                        if (action !== "create") {
                            expect(result).toMatchObject({
                                id: resourceId,
                                settings: before.settings,
                            });
                        }

                        expect(
                            (
                                await db
                                    .select()
                                    .from(resources)
                                    .where(eq(resources.id, result!.id))
                            )[0],
                        ).toEqual(result);
                        expect(refresh).toHaveBeenCalledExactlyOnceWith(oauthCredentials, [
                            configuration,
                        ]);
                        expect(discover).toHaveBeenCalledExactlyOnceWith({
                            provider,
                            serverUrl,
                            token: refreshed.password,
                        });

                        const repo = {
                            url: repositories[0]!.url,
                            branch: "release",
                            credentials: refreshed,
                        };

                        if (action === "push") {
                            expect(push).toHaveBeenCalledExactlyOnceWith(
                                repo,
                                expect.objectContaining({
                                    content: draftSpec,
                                    expectedRevision: revision,
                                }),
                            );
                        } else {
                            expect(read).toHaveBeenCalledExactlyOnceWith(
                                repo,
                                "deploy/compose.yaml",
                                "deploy",
                            );
                            expect(push).not.toHaveBeenCalled();
                        }

                        expect(db.$client.waitingCount).toBe(0);
                        expectNoCredentials(
                            result,
                            (await storedAccount()).encryptedCredentials,
                            refreshed.password,
                            refreshed.refreshToken,
                        );
                    });

                    it("keeps rotated credentials but leaves resources unchanged when Git fails", async () => {
                        const before = await db.select().from(resources).orderBy(resources.id);

                        const failure = new ORPCError("BAD_GATEWAY", {
                            message: "Git unavailable",
                        });

                        if (action === "push") push.mockRejectedValueOnce(failure);
                        else read.mockRejectedValueOnce(failure);
                        await expect(operate()).rejects.toMatchObject({ code: "BAD_GATEWAY" });
                        expect(refresh).toHaveBeenCalledExactlyOnceWith(oauthCredentials, [
                            configuration,
                        ]);
                        expect(
                            decryptGitCredentials((await storedAccount()).encryptedCredentials!, {
                                organizationId,
                                connectionId: oauthConnectionId,
                            }),
                        ).toEqual(refreshed);
                        expect(await db.select().from(resources).orderBy(resources.id)).toEqual(
                            before,
                        );
                    });

                    if (action === "create") return;

                    it.each(["draft", "source"] as const)(
                        "rejects a stale %s before refreshing credentials",
                        async (changed) => {
                            const before = await storedResource();
                            const accountBefore = await storedAccount();
                            const expected = snapshot();

                            if (changed === "draft") expected.expectedSpec = draftSpec;
                            else expected.expectedSource.branch = "stale-branch";
                            await expect(operate(expected)).rejects.toMatchObject({
                                code: "CONFLICT",
                            });
                            expect(await storedResource()).toEqual(before);
                            expect(await storedAccount()).toEqual(accountBefore);
                            expectNoGitIO();
                        },
                    );

                    it.each(["draft", "source"] as const)(
                        "revalidates a %s changed during preparation before writing or pushing",
                        async (changed) => {
                            let concurrent: typeof resources.$inferSelect | undefined;
                            // Deterministically interleave a real editor after refresh but before the resource lock.
                            discover.mockImplementationOnce(async () => {
                                concurrent =
                                    changed === "draft"
                                        ? await call(
                                              resourcesRouter.updateComposeSpec,
                                              {
                                                  ...snapshot(),
                                                  spec: draftSpec,
                                              },
                                              { context: memberContext },
                                          )
                                        : await call(resourcesRouter.detachGitSource, snapshot(), {
                                              context: memberContext,
                                          });

                                return { repositories, truncated: false };
                            });
                            await expect(operate()).rejects.toMatchObject({ code: "CONFLICT" });
                            expect(concurrent).toBeDefined();
                            expect(await storedResource()).toEqual(concurrent);
                            expect(push).not.toHaveBeenCalled();
                            expect(refresh).toHaveBeenCalledExactlyOnceWith(oauthCredentials, [
                                configuration,
                            ]);
                            expect(
                                decryptGitCredentials(
                                    (await storedAccount()).encryptedCredentials!,
                                    {
                                        organizationId,
                                        connectionId: oauthConnectionId,
                                    },
                                ),
                            ).toEqual(refreshed);
                        },
                    );
                },
            );

            it.each(["missing", "id", "provider", "host", "path"] as const)(
                "rejects a changed OAuth %s before refresh or token use",
                async (changed) => {
                    const configured = { ...configuration };

                    if (changed === "id") configured.id = "another-app";

                    if (changed === "provider")
                        configured.provider = provider === "github" ? "forgejo" : "github";

                    if (changed === "host") configured.serverUrl = "https://rogue.example";

                    if (changed === "path") configured.serverUrl = `${serverUrl}/other`;
                    oauthProviders.mockResolvedValue(changed === "missing" ? [] : [configured]);
                    const before = await db.select().from(gitConnections);
                    await expect(
                        call(
                            connectionsRouter.getRepositories,
                            { connectionId: oauthConnectionId },
                            { context: memberContext },
                        ),
                    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
                    expect(await db.select().from(gitConnections)).toEqual(before);
                    expectNoGitIO();
                },
            );

            it("rejects foreign organizations before reading OAuth configuration or refreshing", async () => {
                await expect(
                    call(
                        connectionsRouter.getRepositories,
                        { connectionId: oauthConnectionId },
                        { context: foreignContext },
                    ),
                ).rejects.toMatchObject({ code: "NOT_FOUND" });
                expect(oauthProviders).not.toHaveBeenCalled();
                expectNoGitIO();
            });

            it("allows explicit token replacement to recover an unconfigured OAuth account", async () => {
                oauthProviders.mockResolvedValue([]);

                const updated = await call(
                    connectionsRouter.update,
                    {
                        connectionId: oauthConnectionId,
                        name: "Token account",
                        credentials: input.credentials,
                    },
                    { context: adminContext },
                );

                expect(updated.authType).toBe("token");

                const [stored] = await db
                    .select()
                    .from(gitConnections)
                    .where(eq(gitConnections.id, oauthConnectionId));

                expect(
                    decryptGitCredentials(stored!.encryptedCredentials!, {
                        organizationId,
                        connectionId: oauthConnectionId,
                    }),
                ).toEqual(gitCredentials);
                expect(refresh).not.toHaveBeenCalled();
                expect(oauthProviders).not.toHaveBeenCalled();
                expectNoCredentials(
                    updated,
                    stored!.encryptedCredentials,
                    oauthCredentials.refreshToken,
                );
            });
        });
    });

    it("allows organization deletion to cascade through connected resources", async () => {
        const rollback = new Error("test rollback");
        await expect(
            db
                .transaction(async (tx) => {
                    await tx.delete(organization).where(eq(organization.id, organizationId));
                    expect(
                        await tx.select().from(resources).where(eq(resources.id, resourceId)),
                    ).toEqual([]);
                    expect(
                        await tx
                            .select()
                            .from(gitConnections)
                            .where(eq(gitConnections.id, connectionId)),
                    ).toEqual([]);
                    throw rollback;
                })
                .catch((error) => {
                    throw error.cause ?? error;
                }),
        ).rejects.toBe(rollback);
    });

    it("can replace credentials that can no longer be decrypted", async () => {
        await db
            .update(gitConnections)
            .set({ encryptedCredentials: "unreadable-old-envelope" })
            .where(eq(gitConnections.id, connectionId));

        const result = await call(
            connectionsRouter.update,
            {
                connectionId,
                name: "Recovered",
                credentials,
            },
            { context: adminContext },
        );

        expect(result.hasCredentials).toBe(true);
        expectNoCredentials(result);
        await call(
            connectionsRouter.readFile,
            { connectionId, repositoryUrl, branch: "main", path: "deploy/compose.yaml" },
            { context: memberContext },
        );
        expect(read).toHaveBeenCalledWith(
            { url: repositoryUrl, branch: "main", credentials },
            "deploy/compose.yaml",
        );
    });

    it("lets members browse/read using decrypted credentials without returning them", async () => {
        const files = await call(
            connectionsRouter.listFiles,
            { connectionId, repositoryUrl, branch: "main" },
            { context: memberContext },
        );

        expect(files).toEqual({ revision, files: ["deploy/compose.yaml"] });
        expect(list).toHaveBeenCalledWith({ url: repositoryUrl, branch: "main", credentials });

        const file = await call(
            connectionsRouter.readFile,
            { connectionId, repositoryUrl, branch: "release", path: "deploy/compose.yaml" },
            { context: memberContext },
        );

        expect(file).toEqual({
            revision,
            message: "Update Compose",
            path: "deploy/compose.yaml",
            content: rawSpec,
            blob: gitBlobId(rawSpec, revision),
            tree,
        });
        expect(read).toHaveBeenCalledWith(
            { url: repositoryUrl, branch: "release", credentials },
            "deploy/compose.yaml",
        );
        expectNoCredentials({ files, file });
    });

    it("rejects unauthenticated and stale/forged organization membership", async () => {
        await expect(
            call(connectionsRouter.list, undefined, {
                context: { ...memberContext, session: null },
            }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

        const forged = {
            ...memberContext,
            session: {
                ...memberContext.session!,
                session: {
                    ...memberContext.session!.session,
                    activeOrganizationId: foreignOrganizationId,
                },
            },
        };

        await expect(
            call(connectionsRouter.list, undefined, { context: forged }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await db.$client.query("DELETE FROM member WHERE user_id = $1 AND organization_id = $2", [
            memberContext.session!.user.id,
            organizationId,
        ]);

        try {
            await expect(
                call(
                    connectionsRouter.readFile,
                    { connectionId, repositoryUrl, branch: "main", path: "compose.yaml" },
                    { context: memberContext },
                ),
            ).rejects.toMatchObject({ code: "FORBIDDEN" });
        } finally {
            await db.$client.query(
                "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'member', now())",
                [randomUUID(), organizationId, memberContext.session!.user.id],
            );
        }

        expectNoGitIO();
    });

    it.each([
        "testConnection",
        "getRepositories",
        "listFiles",
        "readFile",
        "update",
        "delete",
        "pushFile",
        "import",
        "attach",
    ] as const)("hides foreign connection IDs from %s", async (action) => {
        const context = adminContext;
        const input = { connectionId: foreignConnectionId, repositoryUrl, branch: "main" };
        const before = await storedResource();

        const actions = {
            testConnection: () =>
                call(
                    connectionsRouter.testConnection,
                    { connectionId: foreignConnectionId },
                    { context },
                ),
            getRepositories: () =>
                call(
                    connectionsRouter.getRepositories,
                    { connectionId: foreignConnectionId },
                    { context },
                ),
            listFiles: () => call(connectionsRouter.listFiles, input, { context }),
            readFile: () =>
                call(connectionsRouter.readFile, { ...input, path: "compose.yaml" }, { context }),
            update: () =>
                call(
                    connectionsRouter.update,
                    { connectionId: foreignConnectionId, name: "Foreign" },
                    { context },
                ),
            delete: () => call(connectionsRouter.delete, input, { context }),
            pushFile: () =>
                call(
                    connectionsRouter.pushFile,
                    {
                        ...input,
                        path: "compose.yaml",
                        content: draftSpec,
                        expectedRevision: revision,
                        message: "Foreign",
                    },
                    { context },
                ),
            import: () =>
                call(
                    resourcesRouter.createResource,
                    { projectId, name: "Foreign", git: { ...source(), ...input } },
                    { context },
                ),
            attach: () =>
                call(
                    resourcesRouter.setGitSource,
                    { ...target(), ...source(), ...input, expectedSpec: rawSpec },
                    { context },
                ),
        };

        await expect(actions[action]()).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await storedResource()).toEqual(before);
        expectNoGitIO();
    });

    it.each(["foreign", "mismatched", "managed"] as const)(
        "blocks every resource Git operation for %s project/resource IDs",
        async (kind) => {
            const context = adminContext;

            // Clowder manages the monitoring resource itself; other internal resources are editable.
            if (kind === "managed")
                await db.$client.query(
                    `INSERT INTO cluster_monitoring (cluster_id, project_id, resource_id, encrypted_password)
                     SELECT cluster_id, id, $2, 'unused' FROM projects WHERE id = $1`,
                    [projectId, resourceId],
                );

            const input = target();

            if (kind === "foreign") input.projectId = foreignProjectId;

            if (kind !== "managed") input.resourceId = foreignResourceId;

            const before = await storedResource();

            const actions = [
                () =>
                    call(
                        resourcesRouter.setGitSource,
                        { ...input, ...source(), expectedSpec: rawSpec },
                        { context },
                    ),
                () =>
                    call(
                        resourcesRouter.pullGitSource,
                        { ...input, expectedSpec: rawSpec },
                        { context },
                    ),
                () => call(resourcesRouter.detachGitSource, input, { context }),
                () =>
                    call(resourcesRouter.pushGitSource, { ...pushInput(), ...input }, { context }),
                () =>
                    call(
                        resourcesRouter.updateComposeSpec,
                        { ...input, spec: draftSpec },
                        { context },
                    ),
            ];

            try {
                for (const action of actions)
                    await expect(action()).rejects.toMatchObject({ code: "NOT_FOUND" });
                expect(await storedResource()).toEqual(before);
                expectNoGitIO();
            } finally {
                await db.$client.query("DELETE FROM cluster_monitoring WHERE resource_id = $1", [
                    resourceId,
                ]);
            }
        },
    );

    it("commits a comment its committer can't see only when it's in Git already", async () => {
        const stored = `# was hunter2\n${rawSpec}`;
        const all = await db.select().from(memberGrants);

        const { resources: actions, ...rest } = memberScopeCatalog;

        await db.update(memberGrants).set({
            permissions: { ...rest, resources: actions.filter((action) => action !== "secrets") },
        });
        await db.update(resources).set({ draftSpec: stored }).where(eq(resources.id, resourceId));

        try {
            const shown = await call(
                resourcesRouter.getResource,
                { projectId, resourceId },
                { context: memberContext },
            );

            expect(shown.draftSpec).not.toContain("hunter2");

            const commit = (content: string) => {
                read.mockResolvedValueOnce({
                    revision,
                    message: "",
                    path: "deploy/compose.yaml",
                    content,
                    blob: gitBlobId(content, revision),
                    tree,
                });

                return call(
                    resourcesRouter.pushGitSource,
                    {
                        ...pushInput(),
                        expectedSpec: shown.draftSpec,
                        spec: shown.draftSpec!.replace("alpine", "stable"),
                    },
                    { context: memberContext },
                );
            };

            // A pull would drop config edits they can't see.
            await db
                .update(resources)
                .set({ draftConfigFiles: { "app.conf": "hunter2" } })
                .where(eq(resources.id, resourceId));
            const pull = { projectId, resourceId, expectedSpec: shown.draftSpec };

            for (const edit of [
                () =>
                    call(
                        resourcesRouter.pullGitSource,
                        { ...pull, expectedSource: expectedSource() },
                        { context: memberContext },
                    ),
                () =>
                    call(
                        resourcesRouter.detachGitSource,
                        { ...pull, expectedSource: expectedSource() },
                        { context: memberContext },
                    ),
            ])
                await expect(edit()).rejects.toMatchObject({ code: "FORBIDDEN" });

            await db
                .update(resources)
                .set({ draftConfigFiles: null })
                .where(eq(resources.id, resourceId));

            await expect(commit(rawSpec)).rejects.toMatchObject({ code: "FORBIDDEN" });
            expect(push).not.toHaveBeenCalled();

            const pushed = await commit(stored);
            expect(JSON.stringify(pushed)).not.toContain("hunter2");
            expect(push.mock.calls[0]?.[1].content).toBe(stored.replace("alpine", "stable"));
        } finally {
            for (const { id, permissions } of all)
                await db.update(memberGrants).set({ permissions }).where(eq(memberGrants.id, id));
        }
    });

    it("refuses to write a reference its caller can't read", async () => {
        const all = await db.select().from(memberGrants);
        const { resources: actions, ...rest } = memberScopeCatalog;
        const referencedId = randomUUID();
        const reference = `{{ ${referencedId}.TOKEN }}`;

        const draft =
            "apiVersion: v1\nkind: Pod\nmetadata: { name: a }\nspec: { containers: [{ name: a, image: a }] }\n";

        const manifests = `apiVersion: v1\nkind: Pod\nmetadata: { name: a }\nspec: { containers: [{ name: a, image: a, env: [{ name: A, value: "${reference}" }] }] }\n`;

        await db
            .insert(resources)
            .values({ id: referencedId, projectId, environmentId: projectId, name: "target" });
        await db.update(memberGrants).set({
            permissions: { ...rest, resources: actions.filter((action) => action !== "secrets") },
        });
        await db
            .update(resources)
            .set({ type: "manifests", draftSpec: draft })
            .where(eq(resources.id, resourceId));
        list.mockResolvedValue({ revision, files: ["deploy/compose.yaml"] });
        read.mockResolvedValue({
            revision,
            message: "",
            path: "deploy/compose.yaml",
            content: manifests,
            blob: gitBlobId(manifests, revision),
            tree,
        });

        try {
            const by = { context: memberContext };
            const refused = { message: "You don't have access to a referenced resource." };

            const current = { ...target(), expectedSpec: draft };

            for (const write of [
                () => call(resourcesRouter.setGitSource, { ...current, ...source() }, by),
                () => call(resourcesRouter.pullGitSource, current, by),
                () => call(resourcesRouter.updateComposeSpec, { ...current, spec: manifests }, by),
            ])
                await expect(write()).rejects.toMatchObject(refused);

            expect((await storedResource()).draftSpec).toBe(draft);
        } finally {
            await db.delete(resources).where(eq(resources.id, referencedId));

            for (const { id, permissions } of all)
                await db.update(memberGrants).set({ permissions }).where(eq(memberGrants.id, id));
        }
    });

    it("imports raw YAML from a directory and uses the read revision, not the earlier listing", async () => {
        read.mockResolvedValueOnce({
            revision: nextRevision,
            message: "Update Compose",
            path: "deploy/compose.yaml",
            content: rawSpec,
            blob: gitBlobId(rawSpec, nextRevision),
            tree,
        });

        const imported = await call(
            resourcesRouter.createResource,
            { projectId, name: "Imported", git: source() },
            { context: memberContext },
        );

        expect(imported).toMatchObject({
            draftSpec: rawSpec,
            spec: null,
            gitConnectionId: connectionId,
            gitSource: {
                repositoryUrl,
                branch: "release",
                path: "deploy/compose.yaml",
                revision: nextRevision,
                blob: gitBlobId(rawSpec, nextRevision),
                tree,
                autoDeploy: false,
                watchPath: "deploy",
            },
        });
        expect(read).toHaveBeenCalledWith(
            { url: repositoryUrl, branch: "release", credentials },
            "deploy/compose.yaml",
            "deploy",
        );
        expect(
            (await db.select().from(resources).where(eq(resources.id, imported!.id)))[0],
        ).toEqual(imported);
        expectNoCredentials(imported, (await storedConnection()).encryptedCredentials);
        expect(push).not.toHaveBeenCalled();
    });

    it("imports a public repository without a connection, over HTTPS only", async () => {
        const { connectionId: _, ...publicSource } = source();

        const imported = await call(
            resourcesRouter.createResource,
            { projectId, name: "Public", git: publicSource },
            { context: memberContext },
        );

        expect(imported).toMatchObject({
            gitConnectionId: null,
            gitSource: { repositoryUrl, path: "deploy/compose.yaml" },
        });
        expect(list).toHaveBeenCalledWith({
            url: repositoryUrl,
            branch: "release",
            credentials: {},
        });

        await expect(
            call(
                resourcesRouter.createResource,
                {
                    projectId,
                    name: "Public",
                    git: { ...publicSource, repositoryUrl: "git@example.com:team/app.git" },
                },
                { context: memberContext },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("imports a repository without a Compose file as an app it builds, which pulls never replace", async () => {
        list.mockResolvedValueOnce({ revision, files: ["Dockerfile", "src/index.js"] });
        read.mockResolvedValueOnce({
            revision,
            message: "Init",
            path: ".",
            content: "",
            blob: "",
            tree,
        });

        const imported = await call(
            resourcesRouter.createResource,
            { projectId, name: "App", git: { ...source(), path: "./" } },
            { context: memberContext },
        );

        // The test cluster has no sidecar to reserve a domain.
        const compose = appCompose(repositoryUrl, ".", false, false);

        expect(imported).toMatchObject({
            draftSpec: compose,
            gitSource: { path: ".", app: true, revision, blob: "", tree, watchPath: "." },
        });
        expect(read).toHaveBeenCalledWith(expect.anything(), null, ".");

        const snapshot = {
            projectId,
            resourceId: imported!.id,
            expectedSpec: compose,
            expectedSource: { ...source(), path: ".", revision },
        };

        read.mockResolvedValueOnce({
            revision: nextRevision,
            message: "Update",
            path: ".",
            content: "",
            blob: "",
            tree,
        });

        const pulled = await call(resourcesRouter.pullGitSource, snapshot, {
            context: memberContext,
        });

        expect(pulled).toMatchObject({
            draftSpec: compose,
            gitSource: { revision: nextRevision, message: "Update" },
        });

        await expect(
            call(
                resourcesRouter.pushGitSource,
                {
                    ...snapshot,
                    expectedSource: { ...snapshot.expectedSource, revision: nextRevision },
                    spec: compose,
                    expectedRevision: nextRevision,
                    message: "Update Compose",
                },
                { context: adminContext },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(push).not.toHaveBeenCalled();
    });

    it("allows member attach, pull, and detach without changing deployed source, settings or pushing", async () => {
        await db
            .update(resources)
            .set({ draftSpec: null, gitConnectionId: null, gitSource: null })
            .where(eq(resources.id, resourceId));

        const attached = await call(
            resourcesRouter.setGitSource,
            { ...target(), ...source(), expectedSpec: null, expectedSource: null },
            { context: memberContext },
        );

        expect(attached).toMatchObject({
            draftSpec: rawSpec,
            spec: deployedSpec,
            gitConnectionId: connectionId,
            gitSource: {
                repositoryUrl,
                path: "deploy/compose.yaml",
                branch: "release",
                revision,
            },
        });
        read.mockResolvedValueOnce({
            revision: nextRevision,
            message: "Update Compose",
            path: "deploy/compose.yaml",
            content: draftSpec,
            blob: gitBlobId(draftSpec, nextRevision),
            tree,
        });

        const pulled = await call(
            resourcesRouter.pullGitSource,
            { ...target(), expectedSpec: rawSpec },
            { context: memberContext },
        );

        expect(pulled).toMatchObject({
            draftSpec,
            spec: deployedSpec,
            gitSource: { revision: nextRevision },
            settings: attached.settings,
        });

        const detached = await call(
            resourcesRouter.detachGitSource,
            {
                ...target(),
                expectedSpec: draftSpec,
                expectedSource: { ...expectedSource(), revision: nextRevision },
            },
            { context: memberContext },
        );

        expect(detached).toMatchObject({
            draftSpec,
            spec: deployedSpec,
            gitConnectionId: null,
            gitSource: null,
            settings: attached.settings,
        });
        expectNoCredentials({ attached, pulled, detached });
        expect(push).not.toHaveBeenCalled();
    });

    it("saves a member's draft locally without Git I/O or changing deployed source or source metadata", async () => {
        const before = await storedResource();

        const saved = await call(
            resourcesRouter.updateComposeSpec,
            { ...target(), spec: draftSpec },
            { context: memberContext },
        );

        expect(saved).toMatchObject({
            draftSpec,
            spec: deployedSpec,
            gitConnectionId: before.gitConnectionId,
            gitSource: before.gitSource,
            settings: before.settings,
        });
        expect(await storedResource()).toEqual(saved);
        expectNoCredentials(saved);
        expectNoGitIO();
    });

    it("rejects a stale save after another editor saves, then accepts a refreshed snapshot", async () => {
        const snapshot = target();

        const saved = await call(
            resourcesRouter.updateComposeSpec,
            { ...snapshot, spec: draftSpec },
            { context: memberContext },
        );

        await expect(
            call(
                resourcesRouter.updateComposeSpec,
                { ...snapshot, spec: rawSpec },
                { context: adminContext },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await storedResource()).toEqual(saved);

        const refreshed = await call(
            resourcesRouter.updateComposeSpec,
            { ...snapshot, spec: rawSpec, expectedSpec: draftSpec },
            { context: adminContext },
        );

        expect(refreshed).toMatchObject({
            draftSpec: rawSpec,
            spec: deployedSpec,
            gitSource: saved.gitSource,
        });
        expectNoGitIO();
    });

    it("saves a new local draft with null expectedSpec and expectedSource", async () => {
        await db
            .update(resources)
            .set({ draftSpec: null, spec: null, gitConnectionId: null, gitSource: null })
            .where(eq(resources.id, resourceId));

        const saved = await call(
            resourcesRouter.updateComposeSpec,
            { ...target(), spec: draftSpec, expectedSpec: null, expectedSource: null },
            { context: memberContext },
        );

        expect(saved).toMatchObject({
            draftSpec,
            spec: null,
            gitConnectionId: null,
            gitSource: null,
        });
        expect(await storedResource()).toEqual(saved);
        expectNoGitIO();
    });

    describe.each(["save", "attach", "pull", "detach", "push"] as const)(
        "%s snapshot preconditions",
        (action) => {
            function mutate(snapshot: {
                expectedSpec: string | null;
                expectedSource: ReturnType<typeof expectedSource> | null;
            }) {
                const input = { projectId, resourceId, ...snapshot };
                const context = action === "push" ? adminContext : memberContext;

                const actions = {
                    save: () =>
                        call(
                            resourcesRouter.updateComposeSpec,
                            { ...input, spec: draftSpec },
                            { context },
                        ),
                    attach: () =>
                        call(resourcesRouter.setGitSource, { ...input, ...source() }, { context }),
                    pull: () => call(resourcesRouter.pullGitSource, input, { context }),
                    detach: () => call(resourcesRouter.detachGitSource, input, { context }),
                    push: () =>
                        call(
                            resourcesRouter.pushGitSource,
                            {
                                ...input,
                                spec: draftSpec,
                                expectedRevision: revision,
                                message: "Stale editor",
                            },
                            { context },
                        ),
                };

                return actions[action]();
            }

            it.each([
                "path",
                "repository",
                "branch",
                "connection",
                "revision",
                "detached",
                "attached",
            ] as const)(
                "rejects a changed %s with identical saved text before Git I/O",
                async (changed) => {
                    const snapshot: Parameters<typeof mutate>[0] = target();

                    if (changed === "attached" || changed === "detached") {
                        await call(resourcesRouter.detachGitSource, target(), {
                            context: memberContext,
                        });

                        if (changed === "attached") {
                            snapshot.expectedSource = null;
                            await call(
                                resourcesRouter.setGitSource,
                                {
                                    ...target(),
                                    ...source(),
                                    expectedSource: null,
                                },
                                { context: memberContext },
                            );
                        }
                    } else if (changed === "revision") {
                        read.mockResolvedValueOnce({
                            revision: nextRevision,
                            message: "Update Compose",
                            path: "deploy/compose.yaml",
                            content: rawSpec,
                            blob: gitBlobId(rawSpec, nextRevision),
                            tree,
                        });
                        await call(resourcesRouter.pullGitSource, target(), {
                            context: memberContext,
                        });
                    } else {
                        const replacement = { ...source(), path: "deploy/compose.yaml" };

                        if (changed === "path") {
                            replacement.path = "other/compose.yaml";
                            list.mockResolvedValue({
                                revision,
                                files: ["deploy/compose.yaml", replacement.path],
                            });
                        } else if (changed === "branch") {
                            replacement.branch = "other-branch";
                        } else if (changed === "repository") {
                            replacement.repositoryUrl = "https://example.com/team/other.git";
                            await call(
                                connectionsRouter.update,
                                {
                                    connectionId,
                                    name: "More repositories",
                                    repositories: [
                                        ...genericAccount.repositories,
                                        {
                                            url: replacement.repositoryUrl,
                                            name: "team/other",
                                            defaultBranch: "main",
                                        },
                                    ],
                                },
                                { context: adminContext },
                            );
                        } else {
                            const connection = await call(
                                connectionsRouter.create,
                                {
                                    name: "Another connection",
                                    ...genericAccount,
                                },
                                { context: adminContext },
                            );

                            replacement.connectionId = connection.id;
                        }

                        await call(
                            resourcesRouter.setGitSource,
                            {
                                ...target(),
                                ...replacement,
                            },
                            { context: memberContext },
                        );
                    }

                    const current = await storedResource();
                    expect(current.draftSpec).toBe(snapshot.expectedSpec);
                    expect(current.spec).toBe(deployedSpec);

                    if (changed !== "revision" && changed !== "detached") {
                        expect(current.gitSource?.revision).toBe(revision);
                    }

                    const currentSource = current.gitSource
                        ? { connectionId: current.gitConnectionId, ...current.gitSource }
                        : null;

                    expect(currentSource).not.toEqual(snapshot.expectedSource);
                    vi.clearAllMocks();

                    await expect(mutate(snapshot)).rejects.toMatchObject({ code: "CONFLICT" });
                    expect(await storedResource()).toEqual(current);
                    expectNoGitIO();
                },
            );

            it.each(["expectedSpec", "expectedSource"])(
                "requires %s rather than silently accepting an unguarded mutation",
                async (field) => {
                    const before = await storedResource();
                    const snapshot = target();
                    // Exercise malformed runtime input without weakening the typed API client.
                    Reflect.deleteProperty(snapshot, field);
                    await expect(mutate(snapshot)).rejects.toMatchObject({
                        code: "BAD_REQUEST",
                    });
                    expect(await storedResource()).toEqual(before);
                    expectNoGitIO();
                },
            );
        },
    );

    it.each(["save", "attach", "pull", "detach", "push"] as const)(
        "rejects stale expectedSpec during %s without Git I/O or mutation",
        async (action) => {
            const before = await storedResource();
            const context = adminContext;

            const actions = {
                save: () =>
                    call(
                        resourcesRouter.updateComposeSpec,
                        { ...target(), spec: draftSpec, expectedSpec: null },
                        { context },
                    ),
                attach: () =>
                    call(
                        resourcesRouter.setGitSource,
                        { ...target(), ...source(), expectedSpec: null },
                        { context },
                    ),
                pull: () =>
                    call(
                        resourcesRouter.pullGitSource,
                        { ...target(), expectedSpec: draftSpec },
                        { context },
                    ),
                push: () =>
                    call(
                        resourcesRouter.pushGitSource,
                        { ...pushInput(), expectedSpec: draftSpec },
                        { context },
                    ),
                detach: () =>
                    call(
                        resourcesRouter.detachGitSource,
                        { ...target(), expectedSpec: draftSpec },
                        { context },
                    ),
            };

            await expect(actions[action]()).rejects.toMatchObject({ code: "CONFLICT" });
            expect(await storedResource()).toEqual(before);
            expectNoGitIO();
        },
    );

    it("rejects a stale stored Git revision before pushing", async () => {
        const before = await storedResource();
        await expect(
            call(
                resourcesRouter.pushGitSource,
                { ...pushInput(), expectedRevision: nextRevision },
                { context: adminContext },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await storedResource()).toEqual(before);
        expectNoGitIO();
    });

    it.each(["CONFLICT", "BAD_GATEWAY"] as const)(
        "preserves draft and revision when remote push fails with %s",
        async (code) => {
            const before = await storedResource();
            push.mockRejectedValueOnce(new ORPCError(code, { message: "Git push failed" }));
            await expect(
                call(resourcesRouter.pushGitSource, pushInput(), { context: adminContext }),
            ).rejects.toMatchObject({ code });
            expect(push).toHaveBeenCalledOnce();
            expect(push.mock.calls[0]![1].expectedRevision).toBe(revision);
            expect(await storedResource()).toEqual(before);
        },
    );

    it("pushes as the admin and persists the exact draft and returned revision", async () => {
        const result = await call(resourcesRouter.pushGitSource, pushInput(), {
            context: adminContext,
        });

        expect(push).toHaveBeenCalledExactlyOnceWith(
            { url: repositoryUrl, branch: "release", credentials },
            {
                path: "deploy/compose.yaml",
                content: draftSpec,
                expectedRevision: revision,
                message: "Update Compose",
                author: { name: "admin", email: "admin@example.test" },
                watchPath: "deploy",
                expectedTree: tree,
            },
        );
        expect(result).toMatchObject({
            draftSpec,
            spec: deployedSpec,
            gitSource: {
                repositoryUrl,
                path: "deploy/compose.yaml",
                branch: "release",
                revision: nextRevision,
            },
        });
        expect(await storedResource()).toEqual(result);
        expectNoCredentials(result);
    });

    it("commits staged config files with Commit & push", async () => {
        const spec = `${draftSpec}configs:\n  site:\n    file: ./site.css\n`;
        await db
            .update(resources)
            .set({
                draftSpec: spec,
                draftConfigFiles: { "./site.css": "body { color: red; }\n" },
            })
            .where(eq(resources.id, resourceId));

        const result = await call(
            resourcesRouter.pushGitSource,
            { ...pushInput(), spec, expectedSpec: spec },
            { context: adminContext },
        );

        expect(push).toHaveBeenCalledExactlyOnceWith(
            { url: repositoryUrl, branch: "release", credentials },
            expect.objectContaining({
                content: spec,
                files: [{ path: "deploy/site.css", content: "body { color: red; }\n" }],
            }),
        );
        expect(result.draftConfigFiles).toEqual({
            "./site.css": "body { color: red; }\n",
        });
    });

    it.each(["services: [", "not-a-compose-document"])(
        "rejects invalid Compose push before Git I/O or mutation: %s",
        async (spec) => {
            const before = await storedResource();
            await expect(
                call(
                    resourcesRouter.pushGitSource,
                    { ...pushInput(), spec },
                    { context: adminContext },
                ),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
            expect(await storedResource()).toEqual(before);
            expectNoGitIO();
        },
    );

    it("allows direct admin file pushes, forwarding optimistic revision and author without changing drafts", async () => {
        const before = await storedResource();

        const input = {
            connectionId,
            repositoryUrl,
            branch: "release",
            path: "deploy/compose.yaml",
            content: draftSpec,
            expectedRevision: revision,
            message: "Direct edit",
        };

        const result = await call(connectionsRouter.pushFile, input, { context: adminContext });
        expect(result).toEqual(pushed);
        expect(push).toHaveBeenCalledExactlyOnceWith(
            { url: repositoryUrl, branch: "release", credentials },
            expect.objectContaining({
                path: input.path,
                content: draftSpec,
                expectedRevision: revision,
                message: input.message,
                author: { name: "admin", email: "admin@example.test" },
            }),
        );
        expectNoCredentials(result);
        push.mockRejectedValueOnce(
            new ORPCError("CONFLICT", { message: "Git branch changed; reload before saving" }),
        );
        await expect(
            call(connectionsRouter.pushFile, input, { context: adminContext }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await storedResource()).toEqual(before);
    });

    describe.each(["listFiles", "readFile", "pushFile"] as const)(
        "%s selection schema",
        (action) => {
            it.each(["repositoryUrl", "branch"])("requires %s before Git I/O", async (field) => {
                const input = {
                    connectionId,
                    repositoryUrl,
                    branch: "main",
                    path: "compose.yaml",
                    content: rawSpec,
                    expectedRevision: revision,
                    message: "Schema test",
                };

                Reflect.deleteProperty(input, field);
                const before = await storedConnection();

                const attempts = {
                    listFiles: () =>
                        call(connectionsRouter.listFiles, input, { context: adminContext }),
                    readFile: () =>
                        call(connectionsRouter.readFile, input, { context: adminContext }),
                    pushFile: () =>
                        call(connectionsRouter.pushFile, input, { context: adminContext }),
                };

                await expect(attempts[action]()).rejects.toMatchObject({
                    code: "BAD_REQUEST",
                });
                expect(await storedConnection()).toEqual(before);
                expectNoGitIO();
            });
        },
    );

    it("requires repositoryUrl in resource sources and expected source snapshots", async () => {
        const git = source();
        const snapshot = target();
        Reflect.deleteProperty(git, "repositoryUrl");
        Reflect.deleteProperty(snapshot.expectedSource, "repositoryUrl");
        const before = await storedResource();

        const attempts = [
            () =>
                call(
                    resourcesRouter.createResource,
                    { projectId, name: "Invalid", git },
                    { context: memberContext },
                ),
            () =>
                call(
                    resourcesRouter.setGitSource,
                    { ...target(), ...git },
                    { context: memberContext },
                ),
            () =>
                call(
                    resourcesRouter.updateComposeSpec,
                    { ...snapshot, spec: draftSpec },
                    { context: memberContext },
                ),
            () => call(resourcesRouter.pullGitSource, snapshot, { context: memberContext }),
            () => call(resourcesRouter.detachGitSource, snapshot, { context: memberContext }),
            () =>
                call(
                    resourcesRouter.pushGitSource,
                    { ...pushInput(), ...snapshot },
                    { context: adminContext },
                ),
        ];

        for (const attempt of attempts)
            await expect(attempt()).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await storedResource()).toEqual(before);
        expectNoGitIO();
    });

    it("does not forward an unsolicited force flag or bypass optimistic push conflicts", async () => {
        const before = await storedResource();

        const fileInput = {
            connectionId,
            repositoryUrl,
            branch: "main",
            path: "compose.yaml",
            content: rawSpec,
            expectedRevision: revision,
            message: "No force",
            force: true,
        };

        const resourceInput = { ...pushInput(), force: true };
        push.mockRejectedValue(new ORPCError("CONFLICT", { message: "Remote changed" }));
        await expect(
            call(connectionsRouter.pushFile, fileInput, { context: adminContext }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
            call(resourcesRouter.pushGitSource, resourceInput, { context: adminContext }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(push).toHaveBeenCalledTimes(2);

        for (const [, options] of push.mock.calls) {
            expect(options).not.toHaveProperty("force");
            expect(options.expectedRevision).toBe(revision);
        }

        expect(await storedResource()).toEqual(before);
    });

    it.each(["NOT_FOUND", "BAD_GATEWAY", "TIMEOUT"] as const)(
        "leaves the entire resource unchanged when pull fails with %s",
        async (code) => {
            const before = await storedResource();
            read.mockRejectedValueOnce(new ORPCError(code, { message: "Git read failed" }));
            await expect(
                call(
                    resourcesRouter.pullGitSource,
                    { ...target(), expectedSpec: rawSpec },
                    { context: memberContext },
                ),
            ).rejects.toMatchObject({ code });
            expect(await storedResource()).toEqual(before);
            expect(push).not.toHaveBeenCalled();
        },
    );

    it.each(["services: [", "not-a-compose-document"])(
        "rejects invalid Compose on import/attach without mutation: %s",
        async (content) => {
            const before = await storedResource();

            const rowsBefore = await db
                .select()
                .from(resources)
                .where(eq(resources.projectId, projectId));

            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content,
                blob: gitBlobId(content, nextRevision),
                tree,
            });
            await expect(
                call(
                    resourcesRouter.createResource,
                    { projectId, name: "Invalid", git: source() },
                    { context: memberContext },
                ),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await expect(
                call(
                    resourcesRouter.setGitSource,
                    { ...target(), ...source(), expectedSpec: rawSpec },
                    { context: memberContext },
                ),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
            expect(await storedResource()).toEqual(before);
            expect(
                await db.select().from(resources).where(eq(resources.projectId, projectId)),
            ).toEqual(rowsBefore);
        },
    );

    it("rejects invalid pulled Compose without overwriting the saved draft or revision", async () => {
        const before = await storedResource();
        read.mockResolvedValueOnce({
            revision: nextRevision,
            message: "Update Compose",
            path: "deploy/compose.yaml",
            content: "services: [",
            blob: gitBlobId("services: [", nextRevision),
            tree,
        });

        const result = await call(
            resourcesRouter.pullGitSource,
            { ...target(), expectedSpec: rawSpec },
            { context: memberContext },
        ).catch((cause: unknown) => cause);

        expect.soft(result).toMatchObject({ code: "BAD_REQUEST" });
        expect(await storedResource()).toEqual(before);
    });

    it("rolls back connection create/update if repository verification fails", async () => {
        const before = await storedConnection();

        const rowsBefore = await db
            .select()
            .from(gitConnections)
            .where(eq(gitConnections.organizationId, organizationId));

        inspect.mockRejectedValue(
            new ORPCError("BAD_GATEWAY", { message: "Git operation failed" }),
        );
        await expect(
            call(
                connectionsRouter.create,
                { name: "Unavailable", ...genericAccount },
                { context: adminContext },
            ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
        await expect(
            call(
                connectionsRouter.update,
                { connectionId, name: "Unavailable", credentials: {} },
                { context: adminContext },
            ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
        expect(await storedConnection()).toEqual(before);
        expect(
            await db
                .select()
                .from(gitConnections)
                .where(eq(gitConnections.organizationId, organizationId)),
        ).toEqual(rowsBefore);
    });

    it("rejects embedded URL credentials without leaking them or calling Git", async () => {
        const error = await call(
            connectionsRouter.create,
            {
                name: "Unsafe",
                ...genericAccount,
                repositories: [
                    {
                        url: `https://${credentials.username}:${credentials.password}@example.com/repo.git`,
                        name: "repo",
                        defaultBranch: "main",
                    },
                ],
            },
            { context: adminContext },
        ).catch((cause: unknown) => cause);

        expect(error).toMatchObject({ code: "BAD_REQUEST" });
        expectNoCredentials(error);
        expectNoGitIO();
    });

    it("does not expose encrypted credentials or crypto causes when decryption fails", async () => {
        const before = await storedConnection();

        // A ciphertext bound to another connection must not be usable here.
        const [foreign] = await db
            .select()
            .from(gitConnections)
            .where(eq(gitConnections.id, foreignConnectionId));

        await db
            .update(gitConnections)
            .set({ encryptedCredentials: foreign!.encryptedCredentials })
            .where(eq(gitConnections.id, connectionId));

        const error = await call(
            connectionsRouter.readFile,
            { connectionId, repositoryUrl, branch: "main", path: "compose.yaml" },
            { context: memberContext },
        ).catch((cause: unknown) => cause);

        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({ message: "Unable to decrypt Git credentials" });
        expect(error).not.toHaveProperty("cause");
        expectNoCredentials(error, before.encryptedCredentials);
        expectNoCredentials(error, foreign!.encryptedCredentials);
        expectNoGitIO();
    });

    it("restricts deletion in the API and database until resources detach", async () => {
        const before = await storedResource();
        await expect(
            call(connectionsRouter.delete, { connectionId }, { context: adminContext }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
            db.$client.query("DELETE FROM git_connections WHERE id = $1", [connectionId]),
        ).rejects.toMatchObject({ code: "23503" });
        expect(await storedResource()).toEqual(before);
        expect(await storedConnection()).toBeDefined();
        await call(resourcesRouter.detachGitSource, target(), { context: memberContext });
        expect(
            await call(connectionsRouter.delete, { connectionId }, { context: adminContext }),
        ).toEqual({ success: true });
        expect(await storedConnection()).toBeUndefined();
        expect(await storedResource()).toMatchObject({ draftSpec: rawSpec, spec: deployedSpec });
        expectNoGitIO();
    });

    describe("deploying a Git-bound draft", () => {
        const resourceDeployments = () =>
            db.select().from(deployments).where(eq(deployments.resourceId, resourceId));

        it("commits unpushed draft changes, then deploys exactly what was pushed", async () => {
            await db.update(resources).set({ draftSpec }).where(eq(resources.id, resourceId));

            const result = await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context: adminContext },
            );

            expect(push).toHaveBeenCalledExactlyOnceWith(
                { url: repositoryUrl, branch: "release", credentials },
                {
                    path: "deploy/compose.yaml",
                    content: draftSpec,
                    files: [],
                    expectedRevision: revision,
                    message: "Deploy Compose from Clowder",
                    author: { name: "admin", email: "admin@example.test" },
                    watchPath: "deploy",
                    expectedTree: tree,
                },
            );
            expect((await storedResource()).gitSource).toMatchObject(pushed);
            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({
                    id: result.id,
                    spec: draftSpec,
                    // The pushed commit, not the one the draft started from.
                    metadata: {
                        environmentId: projectId,
                        source: "git",
                        trigger: "manual",
                        commit: { sha: nextRevision, message: "Deploy" },
                        // Pinned to the deployed commit, for a build after interpolation.
                        git: expect.objectContaining({ revision: nextRevision }),
                    },
                }),
            ]);
        });

        it("deploys draft changes as overrides without committing them", async () => {
            const edited = { "./site.css": "edited\n" };
            await db
                .update(resources)
                .set({
                    draftSpec: configSpec,
                    draftConfigFiles: edited,
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));
            const before = await storedResource();

            await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );

            expect(push).not.toHaveBeenCalled();
            // The edits stay uncommitted for a later commit, and the source still points at the branch.
            expect(await storedResource()).toMatchObject({
                draftSpec: configSpec,
                draftConfigFiles: edited,
                gitSource: before.gitSource,
            });
            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({ spec: configSpec, status: "queued" }),
            ]);
        });

        it("never commits a redeploy even when commit is requested", async () => {
            await db.update(resources).set({ draftSpec }).where(eq(resources.id, resourceId));

            const result = await call(
                resourcesRouter.deploy,
                { projectId, resourceId, recreate: true, commit: true },
                { context: adminContext },
            );

            expect(push).not.toHaveBeenCalled();
            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({ id: result.id, spec: draftSpec }),
            ]);
        });

        it("uses the given commit message", async () => {
            await db.update(resources).set({ draftSpec }).where(eq(resources.id, resourceId));
            await call(
                resourcesRouter.deploy,
                { projectId, resourceId, message: "Bump nginx" },
                { context: adminContext },
            );

            expect(push).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({ message: "Bump nginx" }),
            );
        });

        it("deploys a draft that matches Git without touching Git", async () => {
            const before = await storedResource();
            await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context: adminContext },
            );

            expectNoGitIO();
            expect((await storedResource()).gitSource).toEqual(before.gitSource);
            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({
                    metadata: {
                        environmentId: projectId,
                        source: "git",
                        trigger: "manual",
                        commit: { sha: revision, message: "Update Compose" },
                        git: expect.objectContaining({ revision }),
                    },
                }),
            ]);
        });

        it("queues nothing when the push is rejected", async () => {
            await db.update(resources).set({ draftSpec }).where(eq(resources.id, resourceId));
            const before = await storedResource();
            push.mockRejectedValueOnce(new ORPCError("CONFLICT"));

            await expect(
                call(resourcesRouter.deploy, { projectId, resourceId }, { context: adminContext }),
            ).rejects.toMatchObject({ code: "CONFLICT" });
            expect(await storedResource()).toEqual(before);
            expect(await resourceDeployments()).toEqual([]);
        });

        const configSpec = `${rawSpec}configs:\n  site:\n    file: ./site.css\n  nginx:\n    file: conf/nginx.conf\n  absolute:\n    file: /etc/clowder.conf\n`;

        const deploymentInput = async (deploymentId: string) =>
            (
                await db
                    .select()
                    .from(resourceDeploymentInputs)
                    .where(eq(resourceDeploymentInputs.deploymentId, deploymentId))
            )[0];

        it("ships relative config files from the Compose file's Git directory", async () => {
            await db
                .update(resources)
                .set({
                    draftSpec: configSpec,
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            const result = await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context: adminContext },
            );

            expect(readFiles).toHaveBeenCalledExactlyOnceWith(
                { url: repositoryUrl, branch: "release", credentials },
                ["deploy/site.css", "deploy/conf/nginx.conf"],
                revision,
            );
            expect(push).not.toHaveBeenCalled();
            expect(await deploymentInput(result.id)).toMatchObject({
                configFiles: {
                    "./site.css": "contents of deploy/site.css",
                    "conf/nginx.conf": "contents of deploy/conf/nginx.conf",
                },
            });
        });

        it("refuses to deploy when the commit moved while its config files were read", async () => {
            await db
                .update(resources)
                .set({
                    draftSpec: configSpec,
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            // A pull lands between reading the configs and locking the resource.
            readFiles.mockImplementationOnce(async (_repo, paths) => {
                const { gitSource } = await storedResource();

                await db
                    .update(resources)
                    .set({ gitSource: { ...gitSource!, revision: "b".repeat(40) } })
                    .where(eq(resources.id, resourceId));

                return Object.fromEntries(paths.map((path) => [path, `contents of ${path}`]));
            });

            await expect(
                call(resourcesRouter.deploy, { projectId, resourceId }, { context: adminContext }),
            ).rejects.toMatchObject({ code: "CONFLICT" });
            expect(await resourceDeployments()).toEqual([]);
        });

        it("commits and ships an edited config file, then clears the edit", async () => {
            await db
                .update(resources)
                .set({
                    draftSpec: configSpec,
                    draftConfigFiles: { "./site.css": "body { color: red; }\n" },
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            const result = await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context: adminContext },
            );

            expect(push).toHaveBeenCalledExactlyOnceWith(
                expect.anything(),
                expect.objectContaining({
                    path: "deploy/compose.yaml",
                    content: configSpec,
                    files: [{ path: "deploy/site.css", content: "body { color: red; }\n" }],
                }),
            );
            expect(await deploymentInput(result.id)).toMatchObject({
                configFiles: {
                    "./site.css": "body { color: red; }\n",
                    "conf/nginx.conf": "contents of deploy/conf/nginx.conf",
                },
            });
            expect((await storedResource()).draftConfigFiles).toBeNull();
        });

        it("keeps a commit off a newer head when a config sits outside the watched directory", async () => {
            const outsideSpec = `${rawSpec}configs:\n  site:\n    file: ../common/site.conf\n`;
            const { gitSource } = await storedResource();

            await db
                .update(resources)
                .set({ draftSpec: outsideSpec })
                .where(eq(resources.id, resourceId));

            await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context: adminContext },
            );

            expect(readFiles).toHaveBeenCalledExactlyOnceWith(
                expect.anything(),
                ["common/site.conf"],
                revision,
            );
            // Without the watched tree, a moved head is a conflict rather than a commit on top of
            // config files this deploy never read.
            expect(push).toHaveBeenCalledExactlyOnceWith(
                expect.anything(),
                expect.objectContaining({ expectedRevision: revision, expectedTree: undefined }),
            );
            expect(gitSource!.watchPath).not.toBe(".");
        });

        it("stages config file edits, dropping one that matches the branch or is reverted", async () => {
            await db
                .update(resources)
                .set({ draftSpec: configSpec })
                .where(eq(resources.id, resourceId));

            const file = { projectId, resourceId, file: "./site.css" };

            const save = (content: string | null) =>
                call(
                    resourcesRouter.updateConfigFile,
                    { ...file, content },
                    { context: memberContext },
                );

            const staged = async () => (await storedResource()).draftConfigFiles;

            await save("edited\n");
            expect(await staged()).toEqual({ "./site.css": "edited\n" });
            expect(
                await call(resourcesRouter.readConfigFile, file, { context: memberContext }),
            ).toEqual({
                content: "edited\n",
                original: "contents of deploy/site.css",
                edited: true,
            });

            // Back to what the branch has, so nothing is left to commit.
            await save("contents of deploy/site.css");
            expect(await staged()).toBeNull();

            await save("edited\n");
            await save(null);
            expect(await staged()).toBeNull();

            await expect(
                call(
                    resourcesRouter.updateConfigFile,
                    { ...file, file: "./unknown.css", content: "x" },
                    { context: memberContext },
                ),
            ).rejects.toMatchObject({ code: "NOT_FOUND" });
        });

        it("stages reverting a deployed config override", async () => {
            const edited = "body { color: red; }\n";
            await db
                .update(resources)
                .set({
                    draftSpec: configSpec,
                    draftConfigFiles: { "./site.css": edited },
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            const result = await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );

            await db
                .update(deployments)
                .set({ status: "ready", finishedAt: new Date() })
                .where(eq(deployments.id, result.id));

            await call(
                resourcesRouter.updateConfigFile,
                { projectId, resourceId, file: "./site.css", content: null },
                { context: memberContext },
            );

            expect((await storedResource()).draftConfigFiles).toEqual({
                "./site.css": "contents of deploy/site.css",
            });
        });

        it("keeps a config revert staged while its override deployment is active", async () => {
            const edited = "body { color: red; }\n";
            await db
                .update(resources)
                .set({
                    draftSpec: configSpec,
                    draftConfigFiles: { "./site.css": edited },
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );
            await call(
                resourcesRouter.updateConfigFile,
                { projectId, resourceId, file: "./site.css", content: null },
                { context: memberContext },
            );

            expect((await storedResource()).draftConfigFiles).toEqual({
                "./site.css": "contents of deploy/site.css",
            });
        });

        it("discards later edits back to deployed config overrides", async () => {
            const edited = "body { color: red; }\n";
            await db
                .update(resources)
                .set({
                    spec: configSpec,
                    draftSpec: configSpec,
                    draftConfigFiles: { "./site.css": edited },
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            const result = await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );

            await db
                .update(deployments)
                .set({ status: "ready", finishedAt: new Date() })
                .where(eq(deployments.id, result.id));
            await db
                .update(resources)
                .set({ draftConfigFiles: { "./site.css": "later edit\n" } })
                .where(eq(resources.id, resourceId));

            await call(
                resourcesRouter.discardChanges,
                { projectId, resourceIds: [resourceId] },
                { context: adminContext },
            );

            expect(await storedResource()).toMatchObject({
                draftSpec: configSpec,
                draftConfigFiles: { "./site.css": edited },
            });
        });

        it("restores a deployed config override after a pull clears the draft", async () => {
            const edited = "body { color: red; }\n";
            await db
                .update(resources)
                .set({
                    spec: configSpec,
                    draftSpec: configSpec,
                    draftConfigFiles: { "./site.css": edited },
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            const result = await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );

            await db
                .update(deployments)
                .set({ status: "ready", finishedAt: new Date() })
                .where(eq(deployments.id, result.id));
            await db
                .update(resources)
                .set({ draftConfigFiles: null })
                .where(eq(resources.id, resourceId));

            await call(
                resourcesRouter.discardChanges,
                { projectId, resourceIds: [resourceId] },
                { context: adminContext },
            );

            expect((await storedResource()).draftConfigFiles).toEqual({
                "./site.css": edited,
            });
        });

        it("drops a config revert once a non-committing deploy ships it", async () => {
            const edited = "body { color: red; }\n";
            await db
                .update(resources)
                .set({
                    draftSpec: configSpec,
                    draftConfigFiles: { "./site.css": edited },
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            const first = await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );

            await db
                .update(deployments)
                .set({ status: "ready", finishedAt: new Date() })
                .where(eq(deployments.id, first.id));
            await call(
                resourcesRouter.updateConfigFile,
                { projectId, resourceId, file: "./site.css", content: null },
                { context: memberContext },
            );

            await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );

            expect((await storedResource()).draftConfigFiles).toBeNull();
        });

        it("drops draft config files the Compose no longer references", async () => {
            await db
                .update(resources)
                .set({
                    draftSpec: rawSpec,
                    draftConfigFiles: { "./site.css": "edited\n" },
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(rawSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );

            expect((await storedResource()).draftConfigFiles).toBeNull();
        });

        it("shows deployed config overrides as live in pending changes", async () => {
            const shipped = "body { color: red; }\n";
            const further = "body { color: blue; }\n";
            await db
                .update(resources)
                .set({
                    spec: configSpec,
                    draftSpec: configSpec,
                    draftConfigFiles: { "./site.css": shipped },
                    gitSource: {
                        ...(await storedResource()).gitSource!,
                        blob: gitBlobId(configSpec, revision),
                    },
                })
                .where(eq(resources.id, resourceId));

            const result = await call(
                resourcesRouter.deploy,
                { projectId, resourceId, commit: false },
                { context: adminContext },
            );

            await db
                .update(deployments)
                .set({ status: "ready", finishedAt: new Date() })
                .where(eq(deployments.id, result.id));

            expect(
                await call(
                    resourcesRouter.getPendingChanges,
                    { projectId, resourceId },
                    { context: adminContext },
                ),
            ).toMatchObject({ configFiles: [] });

            await db
                .update(resources)
                .set({ draftConfigFiles: { "./site.css": further } })
                .where(eq(resources.id, resourceId));

            expect(
                await call(
                    resourcesRouter.getPendingChanges,
                    { projectId, resourceId },
                    { context: adminContext },
                ),
            ).toMatchObject({
                configFiles: [{ file: "./site.css", live: shipped, next: further }],
            });

            await db
                .update(resources)
                .set({ draftConfigFiles: null })
                .where(eq(resources.id, resourceId));

            expect(
                await call(
                    resourcesRouter.getPendingChanges,
                    { projectId, resourceId },
                    { context: adminContext },
                ),
            ).toMatchObject({
                configFiles: [
                    {
                        file: "./site.css",
                        live: shipped,
                        next: "contents of deploy/site.css",
                    },
                ],
            });
        });

        it("rejects config files outside the repository or missing from Git", async () => {
            for (const [file, failure] of [
                ["../../secret.txt", undefined],
                [
                    "missing.css",
                    new ORPCError("NOT_FOUND", { message: "Git file missing.css not found" }),
                ],
            ] as const) {
                if (failure) readFiles.mockRejectedValueOnce(failure);
                await db
                    .update(resources)
                    .set({ draftSpec: `${rawSpec}configs:\n  x:\n    file: ${file}\n` })
                    .where(eq(resources.id, resourceId));

                await expect(
                    call(
                        resourcesRouter.deploy,
                        { projectId, resourceId },
                        { context: adminContext },
                    ),
                ).rejects.toMatchObject({ code: "BAD_REQUEST" });
            }

            expect(readFiles).toHaveBeenCalledOnce();
            expect(push).not.toHaveBeenCalled();
            expect(await resourceDeployments()).toEqual([]);
        });

        it("never pushes an invalid draft", async () => {
            await db
                .update(resources)
                .set({ draftSpec: "services: [" })
                .where(eq(resources.id, resourceId));

            await expect(
                call(resourcesRouter.deploy, { projectId, resourceId }, { context: adminContext }),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
            expect(push).not.toHaveBeenCalled();
        });
    });

    describe("watching Git for auto-deploy", () => {
        const resourceDeployments = () =>
            db.select().from(deployments).where(eq(deployments.resourceId, resourceId));

        const watch = () => watchGitSources(pollDb, new AbortController().signal);

        beforeEach(async () => {
            // Resources left by earlier tests stay in the database; watch only this one.
            await db.$client.query(
                "UPDATE resources SET git_source = jsonb_set(git_source, '{autoDeploy}', 'false') WHERE git_source IS NOT NULL",
            );
            const { gitSource } = await storedResource();
            await db
                .update(resources)
                .set({ gitSource: { ...gitSource!, autoDeploy: true } })
                .where(eq(resources.id, resourceId));
        });

        it("moves an app source to a push without replacing its Compose file", async () => {
            const compose = appCompose(repositoryUrl, "api", false, false);
            const { gitSource } = await storedResource();

            await db
                .update(resources)
                .set({
                    draftSpec: compose,
                    gitSource: {
                        ...gitSource!,
                        path: "api",
                        app: true,
                        blob: "",
                        watchPath: "api",
                    },
                })
                .where(eq(resources.id, resourceId));
            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update API",
                path: "api",
                content: "",
                blob: "",
                tree: "d".repeat(40),
            });
            await watch();

            expect(read).toHaveBeenCalledWith(expect.anything(), null, "api");
            expect(await storedResource()).toMatchObject({
                draftSpec: compose,
                gitSource: { app: true, revision: nextRevision, tree: "d".repeat(40) },
            });
        });

        it("ships an app source's config file edits with its auto-deploy", async () => {
            const { gitSource } = await storedResource();

            await db
                .update(resources)
                .set({
                    draftSpec: "services:\n  api:\n    image: app\n",
                    gitSource: {
                        ...gitSource!,
                        path: "api",
                        app: true,
                        blob: "",
                        watchPath: "api",
                    },
                    // Edited in the dashboard; Git doesn't have it.
                    draftConfigFiles: { "site.css": "edited in Clowder" },
                })
                .where(eq(resources.id, resourceId));
            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update API",
                path: "api",
                content: "",
                blob: "",
                tree: "d".repeat(40),
            });
            await watch();

            const [deployment] = await resourceDeployments();

            expect(deployment?.metadata).toMatchObject({ configOverrides: ["site.css"] });
            expect(
                (
                    await db
                        .select()
                        .from(resourceDeploymentInputs)
                        .where(eq(resourceDeploymentInputs.deploymentId, deployment!.id))
                )[0],
            ).toMatchObject({ configFiles: { "site.css": "edited in Clowder" } });

            await db
                .update(deployments)
                .set({ status: "ready", finishedAt: new Date() })
                .where(eq(deployments.id, deployment!.id));
            await db
                .update(resources)
                .set({
                    spec: "services:\n  api:\n    image: app\n",
                    draftConfigFiles: { "site.css": "later edit" },
                })
                .where(eq(resources.id, resourceId));

            await call(
                resourcesRouter.discardChanges,
                { projectId, resourceIds: [resourceId] },
                { context: adminContext },
            );

            expect((await storedResource()).draftConfigFiles).toEqual({
                "site.css": "edited in Clowder",
            });
        });

        describe("after a rollback", () => {
            const metadata = {
                source: "git",
                trigger: "poll",
                commit: { sha: nextRevision, message: "Older commit" },
            } as const;

            async function rollback(branch = "release", app?: string) {
                const { environmentId } = await storedResource();
                const deploymentId = randomUUID();
                await db.insert(deployments).values({
                    id: deploymentId,
                    jobId: deploymentId,
                    clusterId: (await db.query.projects.findFirst({ where: { id: projectId } }))!
                        .clusterId,
                    resourceId,
                    name: "DeployResource",
                    status: "ready",
                    spec: draftSpec,
                    metadata: {
                        ...metadata,
                        environmentId,
                        git: {
                            connectionId,
                            repositoryUrl,
                            branch,
                            path: app === undefined ? "deploy/compose.yaml" : ".",
                            ...(app && { app }),
                            revision: nextRevision,
                        },
                    },
                    createdAt: new Date(0),
                    finishedAt: new Date(),
                });
                await db
                    .insert(resourceDeploymentInputs)
                    .values({ deploymentId, prefix: "", env: "KEEP=old" });

                return call(
                    resourcesRouter.rollback,
                    { projectId, resourceId, deploymentId },
                    { context: adminContext },
                );
            }

            it("stays on the old commit instead of deploying the head again", async () => {
                const blob = gitBlobId(draftSpec, nextRevision);

                read.mockResolvedValue({
                    revision: nextRevision,
                    message: "Older commit",
                    path: "deploy/compose.yaml",
                    content: draftSpec,
                    blob,
                    tree: "d".repeat(40),
                });
                const { id } = await rollback();

                expect(read).toHaveBeenCalledWith(
                    expect.anything(),
                    "deploy/compose.yaml",
                    "deploy",
                    nextRevision,
                    10_000,
                );
                expect(await storedResource()).toMatchObject({
                    draftSpec,
                    gitSource: {
                        revision: nextRevision,
                        message: "Older commit",
                        blob,
                        tree: "d".repeat(40),
                        autoDeploy: false,
                    },
                });
                expect(
                    (await db.query.deployments.findFirst({ where: { id } }))?.metadata,
                ).toMatchObject({
                    source: "git",
                    trigger: "manual",
                    commit: metadata.commit,
                    git: { revision: nextRevision },
                });

                await db.update(deployments).set({ status: "ready" }).where(eq(deployments.id, id));
                head.mockResolvedValue("e".repeat(40));
                read.mockResolvedValue({
                    revision: "e".repeat(40),
                    message: "Newer commit",
                    path: "deploy/compose.yaml",
                    content: rawSpec,
                    blob: gitBlobId(rawSpec, revision),
                    tree: "f".repeat(40),
                });
                await watch();
                expect(await resourceDeployments()).toHaveLength(2);
            });

            it("works while Git can't be read, leaving the draft uncommitted", async () => {
                read.mockRejectedValue(new Error("Git host is down"));
                await rollback();

                expect((await storedResource()).gitSource).toMatchObject({
                    revision: nextRevision,
                    blob: "",
                    tree: "",
                });
            });

            it("gives the commit back when it's discarded without having finished", async () => {
                const { gitSource } = await storedResource();

                const discard = () =>
                    call(
                        resourcesRouter.discardChanges,
                        { projectId, resourceIds: [resourceId] },
                        { context: adminContext },
                    );

                // The second one starts from the first one's commit.
                for (const status of ["failed", "cancelled"] as const) {
                    const { id } = await rollback();

                    await discard();
                    expect((await storedResource()).gitSource?.revision).toBe(nextRevision);
                    await db.update(deployments).set({ status }).where(eq(deployments.id, id));
                }

                await discard();
                expect((await storedResource()).gitSource).toEqual({
                    ...gitSource,
                    autoDeploy: false,
                });
            });

            it("leaves a commit pulled after an unfinished one alone when discarding", async () => {
                const { id } = await rollback();
                await db
                    .update(deployments)
                    .set({ status: "cancelled" })
                    .where(eq(deployments.id, id));

                const { gitSource } = await storedResource();
                const pulled = { ...gitSource!, revision: "e".repeat(40) };
                await db
                    .update(resources)
                    .set({ gitSource: pulled })
                    .where(eq(resources.id, resourceId));
                await call(
                    resourcesRouter.discardChanges,
                    { projectId, resourceIds: [resourceId] },
                    { context: adminContext },
                );

                expect((await storedResource()).gitSource).toEqual(pulled);
            });

            it("tells the apps of one repository apart", async () => {
                const { gitSource } = await storedResource();
                await db
                    .update(resources)
                    .set({ gitSource: { ...gitSource!, path: "worker", app: true, blob: "" } })
                    .where(eq(resources.id, resourceId));

                await expect(rollback("release", "")).rejects.toThrow("what it deployed from Git");
                await expect(rollback("release", "api")).rejects.toThrow(
                    "came from another source",
                );
                await expect(rollback("release", "worker")).resolves.toBeDefined();
            });

            it("refuses a deployment from another branch", async () => {
                await expect(rollback("main")).rejects.toThrow("came from another source");
                expect((await storedResource()).gitSource?.autoDeploy).toBe(true);
            });
        });

        it("only checks the branch head while nothing was pushed", async () => {
            const before = await storedResource();
            await watch();

            expect(head).toHaveBeenCalledTimes(1);
            expect(read).not.toHaveBeenCalled();
            expect(await storedResource()).toEqual(before);
        });

        it("pulls and deploys a push that changed the watched directory", async () => {
            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: draftSpec,
                blob: gitBlobId(draftSpec, nextRevision),
                tree: "d".repeat(40),
            });
            await watch();

            expect(read).toHaveBeenCalledWith(expect.anything(), "deploy/compose.yaml", "deploy");
            expect(await storedResource()).toMatchObject({
                draftSpec,
                gitSource: {
                    revision: nextRevision,
                    blob: gitBlobId(draftSpec, nextRevision),
                    tree: "d".repeat(40),
                    autoDeploy: true,
                },
            });
            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({
                    status: "queued",
                    spec: draftSpec,
                    metadata: {
                        environmentId: projectId,
                        source: "git",
                        trigger: "poll",
                        commit: { sha: nextRevision, message: "Update Compose" },
                        git: expect.objectContaining({ revision: nextRevision }),
                    },
                }),
            ]);

            // The pulled revision is now synced, so the next tick does nothing.
            head.mockClear();
            read.mockClear();
            await watch();
            expect(read).not.toHaveBeenCalled();
            expect(await resourceDeployments()).toHaveLength(1);
        });

        it("polls and deploys a public repository, which has no connection", async () => {
            await db
                .update(resources)
                .set({ gitConnectionId: null })
                .where(eq(resources.id, resourceId));
            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: draftSpec,
                blob: gitBlobId(draftSpec, nextRevision),
                tree: "d".repeat(40),
            });
            await watch();

            expect(head).toHaveBeenCalledWith({
                url: repositoryUrl,
                branch: "release",
                credentials: {},
            });
            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({
                    status: "queued",
                    spec: draftSpec,
                    metadata: expect.objectContaining({
                        source: "git",
                        trigger: "poll",
                        git: expect.objectContaining({
                            connectionId: null,
                            revision: nextRevision,
                        }),
                    }),
                }),
            ]);
        });

        it("keeps a public repository's draft over unrelated pushes, and deploys it as an override", async () => {
            await db
                .update(resources)
                .set({ gitConnectionId: null, draftSpec })
                .where(eq(resources.id, resourceId));
            head.mockResolvedValue(nextRevision);
            await watch();

            expect((await storedResource()).draftSpec).toBe(draftSpec);
            expect(await resourceDeployments()).toEqual([]);

            // Committing is the default, but nothing can commit to a public repository.
            await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context: adminContext },
            );

            expect(push).not.toHaveBeenCalled();
            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({ spec: draftSpec, status: "queued" }),
            ]);
        });

        it("deploys normally when another file in the watched directory changed", async () => {
            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: rawSpec,
                blob: gitBlobId(rawSpec, nextRevision),
                tree: "d".repeat(40),
            });
            await watch();

            const [deployment] = await resourceDeployments();
            expect(deployment).toMatchObject({ status: "queued", spec: rawSpec });
            expect(
                (
                    await db
                        .select()
                        .from(resourceDeploymentInputs)
                        .where(eq(resourceDeploymentInputs.deploymentId, deployment!.id))
                )[0],
            ).toMatchObject({ recreate: false });
        });

        it("deploys pushed config files, or only pulls when one is missing", async () => {
            const configSpec = `${rawSpec}configs:\n  site:\n    file: site.css\n`;

            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: configSpec,
                blob: gitBlobId(configSpec, nextRevision),
                tree: "d".repeat(40),
            });
            readFiles.mockRejectedValueOnce(
                new ORPCError("NOT_FOUND", { message: "Git file deploy/site.css not found" }),
            );
            await watch();

            expect(await storedResource()).toMatchObject({
                draftSpec: configSpec,
                gitSource: { revision: nextRevision },
            });
            expect(await resourceDeployments()).toEqual([]);

            // Committing the file changes the tree again, so the next tick deploys it.
            head.mockResolvedValue("e".repeat(40));
            read.mockResolvedValue({
                revision: "e".repeat(40),
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: configSpec,
                blob: gitBlobId(configSpec, "e".repeat(40)),
                tree: "f".repeat(40),
            });
            await watch();

            const [deployment] = await resourceDeployments();
            expect(
                (
                    await db
                        .select()
                        .from(resourceDeploymentInputs)
                        .where(eq(resourceDeploymentInputs.deploymentId, deployment!.id))
                )[0],
            ).toMatchObject({ configFiles: { "site.css": "contents of deploy/site.css" } });
        });

        it("reads every resource's config files from one fetch, apart from a broken one", async () => {
            const stored = await storedResource();
            const names = ["site", "missing", "other"];
            const spec = (name: string) => `${rawSpec}configs:\n  c:\n    file: ${name}.css\n`;

            const ids = [resourceId, randomUUID(), randomUUID()];

            await db.insert(resources).values(
                ids.slice(1).map((id, index) => ({
                    ...stored,
                    id,
                    name: names[index + 1]!,
                    slug: `watch-${id}`,
                    gitSource: { ...stored.gitSource!, path: `deploy/${names[index + 1]}.yaml` },
                })),
            );
            await db
                .update(resources)
                .set({ gitSource: { ...stored.gitSource!, path: "deploy/site.yaml" } })
                .where(eq(resources.id, resourceId));
            head.mockResolvedValue(nextRevision);
            read.mockImplementation(async (_repo, path) => {
                const content = spec(path!.slice("deploy/".length, -".yaml".length));

                return {
                    revision: nextRevision,
                    message: "Update Compose",
                    path: path!,
                    content,
                    blob: gitBlobId(content, nextRevision),
                    tree: "d".repeat(40),
                };
            });
            readFileResults.mockImplementationOnce(
                async (_repo, paths) =>
                    new Map(
                        paths.map((path) => [
                            path,
                            path === "deploy/missing.css"
                                ? new ORPCError("NOT_FOUND", { message: "Git file not found" })
                                : `contents of ${path}`,
                        ]),
                    ),
            );
            await watch();

            expect(readFileResults.mock.calls.length + readFiles.mock.calls.length).toBe(1);

            const shipped = await Promise.all(
                ids.map(async (id) =>
                    (
                        await db
                            .select({ configFiles: resourceDeploymentInputs.configFiles })
                            .from(deployments)
                            .innerJoin(
                                resourceDeploymentInputs,
                                eq(resourceDeploymentInputs.deploymentId, deployments.id),
                            )
                            .where(eq(deployments.resourceId, id))
                    ).map(({ configFiles }) => configFiles),
                ),
            );

            expect(shipped).toEqual([
                [{ "site.css": "contents of deploy/site.css" }],
                [],
                [{ "other.css": "contents of deploy/other.css" }],
            ]);
        });

        it("records pushes outside the watched directory without deploying", async () => {
            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: rawSpec,
                blob: gitBlobId(rawSpec, nextRevision),
                tree,
            });
            await watch();

            expect(await storedResource()).toMatchObject({
                draftSpec: rawSpec,
                gitSource: { revision: nextRevision },
            });
            expect(await resourceDeployments()).toEqual([]);
        });

        it("replaces uncommitted edits when a push changes the watched files", async () => {
            const edited = rawSpec.replace("nginx:alpine", "nginx:edited");
            await db
                .update(resources)
                .set({ draftSpec: edited, draftConfigFiles: { "./site.css": "edited\n" } })
                .where(eq(resources.id, resourceId));
            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: draftSpec,
                blob: gitBlobId(draftSpec, nextRevision),
                tree: "d".repeat(40),
            });
            await watch();

            expect(await storedResource()).toMatchObject({
                draftSpec,
                draftConfigFiles: null,
                gitSource: { revision: nextRevision },
            });
            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({ spec: draftSpec, status: "queued" }),
            ]);
        });

        it("retries on the next tick while a deployment is active", async () => {
            await call(
                resourcesRouter.deploy,
                { projectId, resourceId },
                { context: adminContext },
            );
            const before = await storedResource();
            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: draftSpec,
                blob: gitBlobId(draftSpec, nextRevision),
                tree: "d".repeat(40),
            });
            await watch();

            expect(await storedResource()).toEqual(before);
            expect(await resourceDeployments()).toHaveLength(1);
        });

        it("enables auto-deploy for a source bound before blobs and trees were recorded", async () => {
            await db.$client.query(
                "UPDATE resources SET git_source = git_source - 'blob' - 'tree' - 'autoDeploy' - 'watchPath' WHERE id = $1",
                [resourceId],
            );
            await call(
                resourcesRouter.setGitWatch,
                { ...target(), autoDeploy: true, watchPath: "deploy/" },
                { context: adminContext },
            );

            expect((await storedResource()).gitSource).toMatchObject({
                blob: gitBlobId(rawSpec, revision),
                tree,
                autoDeploy: true,
                watchPath: "deploy",
            });

            head.mockResolvedValue(nextRevision);
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: draftSpec,
                blob: gitBlobId(draftSpec, nextRevision),
                tree: "d".repeat(40),
            });
            await watch();

            expect(await resourceDeployments()).toEqual([
                expect.objectContaining({ spec: draftSpec }),
            ]);
        });

        it("refuses to change auto-deploy while Git has unpulled commits", async () => {
            const before = await storedResource();
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: rawSpec,
                blob: gitBlobId(rawSpec, nextRevision),
                tree,
            });

            await expect(
                call(
                    resourcesRouter.setGitWatch,
                    { ...target(), autoDeploy: false, watchPath: "." },
                    { context: adminContext },
                ),
            ).rejects.toMatchObject({ code: "CONFLICT" });
            expect(await storedResource()).toEqual(before);
        });

        it("skips a resource staged for deletion while its push was being read", async () => {
            const before = await storedResource();
            head.mockImplementation(async () => {
                await db
                    .update(resources)
                    .set({ pendingDelete: true })
                    .where(eq(resources.id, resourceId));

                return nextRevision;
            });
            read.mockResolvedValue({
                revision: nextRevision,
                message: "Update Compose",
                path: "deploy/compose.yaml",
                content: draftSpec,
                blob: gitBlobId(draftSpec, nextRevision),
                tree: "d".repeat(40),
            });

            try {
                await watch();

                expect(await storedResource()).toMatchObject({
                    draftSpec: before.draftSpec,
                    gitSource: before.gitSource,
                    pendingDelete: true,
                });
                expect(await resourceDeployments()).toEqual([]);
            } finally {
                await db
                    .update(resources)
                    .set({ pendingDelete: false })
                    .where(eq(resources.id, resourceId));
            }
        });

        it("ignores resources with auto-deploy off", async () => {
            const { gitSource } = await storedResource();
            await db
                .update(resources)
                .set({ gitSource: { ...gitSource!, autoDeploy: false } })
                .where(eq(resources.id, resourceId));
            await watch();

            expect(head).not.toHaveBeenCalled();
        });

        it("checks only the webhook's connection", async () => {
            await watchGitSources(db, new AbortController().signal, randomUUID());
            expect(head).not.toHaveBeenCalled();

            await watchGitSources(db, new AbortController().signal, connectionId);
            expect(head).toHaveBeenCalledTimes(1);
        });

        it("skips a poll while another one runs, but not a webhook's check", async () => {
            const lock = await openAdvisoryLock(pollDb, GIT_POLL_LOCK);

            try {
                expect(await lock.tryAcquire()).toBe(true);
                await watch();
                expect(head).not.toHaveBeenCalled();

                await watchGitSources(db, new AbortController().signal, connectionId);
                expect(head).toHaveBeenCalledTimes(1);
            } finally {
                await lock.release();
            }

            await watch();
            expect(head).toHaveBeenCalledTimes(2);
        });

        describe("with slow repositories", () => {
            const added: string[] = [];

            // More auto-deployed resources, each on its own branch and so checked on its own.
            const addRepositories = async (count: number) => {
                const stored = await storedResource();

                for (let index = 0; index < count; index++) {
                    const id = randomUUID();
                    added.push(id);
                    await db.insert(resources).values({
                        ...stored,
                        id,
                        name: `Slow ${index}`,
                        slug: `slow-${id.slice(0, 8)}`,
                        gitSource: { ...stored.gitSource!, branch: `slow-${index}` },
                    });
                }

                // Rewritten last, so that going one by one would reach it after the slow ones.
                await db
                    .update(resources)
                    .set({ gitSource: stored.gitSource })
                    .where(eq(resources.id, resourceId));
            };

            beforeEach(async () => {
                // Previews need a forge connection and a project that enables them.
                await db
                    .update(gitConnections)
                    .set({ provider: "github" })
                    .where(eq(gitConnections.id, connectionId));
                await db
                    .update(projects)
                    .set({ previewEnvironmentId: projectId, previewsEnabledAt: new Date() })
                    .where(eq(projects.id, projectId));
            });

            afterEach(async () => {
                vi.mocked(Date.now).mockRestore?.();

                for (const id of added.splice(0))
                    await db.delete(resources).where(eq(resources.id, id));
            });

            // Slow branches answer only when released; `release` has a push.
            const hangSlowRepositories = () => {
                const hung: (() => void)[] = [];

                head.mockImplementation((repo) =>
                    repo.branch === "release"
                        ? Promise.resolve(nextRevision)
                        : new Promise((_resolve, reject) =>
                              hung.push(() => reject(new Error("Git operation timed out"))),
                          ),
                );
                read.mockResolvedValue({
                    revision: nextRevision,
                    message: "Update Compose",
                    path: "deploy/compose.yaml",
                    content: draftSpec,
                    blob: gitBlobId(draftSpec, nextRevision),
                    tree: "d".repeat(40),
                });

                return hung;
            };

            it("deploys a healthy one meanwhile, then syncs previews", async () => {
                await addRepositories(3);
                const hung = hangSlowRepositories();
                const run = watch();

                try {
                    await vi.waitFor(async () =>
                        expect(await resourceDeployments()).toHaveLength(1),
                    );
                    expect(pulls).not.toHaveBeenCalled();
                } finally {
                    await vi.waitFor(() => expect(hung).toHaveLength(3));

                    for (const release of hung) release();
                    await run;
                }

                expect(pulls).toHaveBeenCalled();
            });

            it("stops starting repositories in time to sync previews", async () => {
                await addRepositories(8);
                let now = Date.now();
                vi.spyOn(Date, "now").mockImplementation(() => now);
                head.mockImplementation(async () => {
                    now += 3 * 60_000;
                    throw new Error("Git operation timed out");
                });
                await watch();

                // The four in flight finish; the other five wait for a later run.
                expect(head).toHaveBeenCalledTimes(4);
                expect(pulls).toHaveBeenCalled();
            });

            it("returns from an abort only once no repository is still being checked", async () => {
                await addRepositories(3);
                const hung = hangSlowRepositories();
                const controller = new AbortController();
                let settled = false;

                const run = watchGitSources(pollDb, controller.signal).finally(() => {
                    settled = true;
                });

                const aborted = expect(run).rejects.toThrow("aborted");

                await vi.waitFor(() => expect(hung).toHaveLength(3));
                controller.abort();
                await new Promise((resolve) => setTimeout(resolve, 100));
                expect(settled).toBe(false);

                for (const release of hung) release();
                await aborted;
                expect(pulls).not.toHaveBeenCalled();
            });
        });

        it("serializes overlapping watches across two monorepo commits with cross-resource references", async () => {
            const { gitSource, settings: originalSettings } = await storedResource();
            const providerId = randomUUID();
            const rev1 = "1".repeat(40);
            const rev2 = "2".repeat(40);

            await db.insert(resources).values({
                id: providerId,
                projectId,
                environmentId: projectId,
                name: "Backend",
                slug: `backend-${providerId.slice(0, 8)}`,
                type: "compose",
                draftSpec: "services:\n  worker:\n    image: nginx:1.27\n",
                gitConnectionId: connectionId,
                gitSource: {
                    ...gitSource!,
                    path: "backend/compose.yaml",
                    watchPath: "backend",
                    blob: "a".repeat(40),
                    tree: "b".repeat(40),
                    autoDeploy: true,
                },
            });

            await db
                .update(resources)
                .set({
                    settings: {
                        env: `PEER={{ ${providerId}.API_SERVICE_NAME }}\n`,
                    },
                })
                .where(eq(resources.id, resourceId));

            let firstStartedResolve!: () => void;

            const firstStarted = new Promise<void>((resolve) => {
                firstStartedResolve = resolve;
            });

            // Overlap a webhook reading rev2 (adds Backend's `api` service + updates Frontend)
            // with an older poll reading rev1 (no `api` service yet).
            head.mockImplementationOnce(async () => {
                firstStartedResolve();
                await new Promise((resolve) => setTimeout(resolve, 20));

                return rev2;
            }).mockImplementationOnce(async () => rev1);

            let readBatch = 0;

            read.mockImplementation(async (_repo, path) => {
                const isBackend = path === "backend/compose.yaml";
                const isFirstWatch = readBatch < 2;
                readBatch++;

                if (isFirstWatch) {
                    return {
                        revision: rev2,
                        message: "Add api service and wire frontend",
                        path: path ?? "compose.yaml",
                        content: isBackend
                            ? "services:\n  api:\n    image: nginx:1.28\n"
                            : "services:\n  web:\n    image: nginx:1.28\n",
                        blob: isBackend ? "c".repeat(40) : "d".repeat(40),
                        tree: isBackend ? "e".repeat(40) : "f".repeat(40),
                    };
                }

                return {
                    revision: rev1,
                    message: "Older commit without api service",
                    path: path ?? "compose.yaml",
                    content: isBackend
                        ? "services:\n  worker:\n    image: nginx:1.27\n"
                        : "services:\n  web:\n    image: nginx:1.27\n",
                    blob: isBackend ? "7".repeat(40) : "8".repeat(40),
                    tree: isBackend ? "9".repeat(40) : "0".repeat(40),
                };
            });

            try {
                const first = watchGitSources(db, new AbortController().signal, connectionId);
                await firstStarted;
                const second = watchGitSources(pollDb, new AbortController().signal);

                await Promise.all([first, second]);

                // Whether rev1 or rev2 enters the transaction first, once rev2 runs after it
                // (or right away), both resources deploy cleanly at rev2 without rev1 clobbering
                // rev2's staged drafts.
                const frontendAfter = await storedResource();

                const [backendAfter] = await db
                    .select()
                    .from(resources)
                    .where(eq(resources.id, providerId));

                expect(frontendAfter.gitSource?.revision).toBe(rev2);
                expect(backendAfter?.gitSource?.revision).toBe(rev2);
                expect(backendAfter?.draftSpec).toContain("api:");

                const frontendDeploys = await resourceDeployments();

                const backendDeploys = await db
                    .select()
                    .from(deployments)
                    .where(eq(deployments.resourceId, providerId));

                expect(frontendDeploys.some((row) => row.spec?.includes("nginx:1.28"))).toBe(true);
                expect(backendDeploys.some((row) => row.spec?.includes("api:"))).toBe(true);
            } finally {
                await db.delete(deployments).where(eq(deployments.resourceId, providerId));
                await db.delete(resources).where(eq(resources.id, providerId));
                await db
                    .update(resources)
                    .set({ settings: originalSettings })
                    .where(eq(resources.id, resourceId));
            }
        });
    });

    describe("push webhook", () => {
        const queue = vi.spyOn(runtime, "queueGitWatch");

        beforeEach(() => {
            queue.mockReset().mockResolvedValue();
        });

        const deliver = (event: string, body: string, signature: string) =>
            receiveGitWebhook(
                db,
                connectionId,
                new Headers({ "x-forgejo-event": event, "x-forgejo-signature": signature }),
                Buffer.from(body),
            );

        const sign = (body: string) =>
            createHmac("sha256", gitWebhookSecret(connectionId)).update(body).digest("hex");

        it("queues a check of the connection for a signed push", async () => {
            const body = JSON.stringify({ ref: "refs/heads/release" });

            expect(await deliver("push", body, sign(body))).toMatchObject({ status: 202 });
            expect(queue).toHaveBeenCalledExactlyOnceWith(connectionId);
        });

        it("accepts GitHub's prefixed signature", async () => {
            const body = "{}";

            const result = await receiveGitWebhook(
                db,
                connectionId,
                new Headers({
                    "x-github-event": "push",
                    "x-hub-signature-256": `sha256=${sign(body)}`,
                }),
                Buffer.from(body),
            );

            expect(result).toMatchObject({ status: 202 });
            expect(queue).toHaveBeenCalledOnce();
        });

        it("rejects a wrong or missing signature", async () => {
            expect(await deliver("push", "{}", sign("{ }"))).toMatchObject({ status: 401 });
            expect(await deliver("push", "{}", "")).toMatchObject({ status: 401 });
            expect(queue).not.toHaveBeenCalled();
        });

        it("answers pings and ignores other events", async () => {
            expect(await deliver("ping", "{}", sign("{}"))).toMatchObject({ status: 200 });
            expect(await deliver("issues", "{}", sign("{}"))).toMatchObject({ status: 200 });
            expect(queue).not.toHaveBeenCalled();
        });

        it("does not know other connection ids", async () => {
            const result = await receiveGitWebhook(
                db,
                randomUUID(),
                new Headers({ "x-forgejo-event": "push" }),
                Buffer.from("{}"),
            );

            expect(result).toMatchObject({ status: 404 });
        });

        it("shows admins the URL and secret it verifies with", async () => {
            vi.stubEnv("APP_URL", "https://clowder.example.com/base");

            expect(
                await call(connectionsRouter.webhook, { connectionId }, { context: adminContext }),
            ).toEqual({
                url: `https://clowder.example.com/base/git/webhook/${connectionId}`,
                secret: gitWebhookSecret(connectionId),
            });
            await expect(
                call(connectionsRouter.webhook, { connectionId }, { context: foreignContext }),
            ).rejects.toMatchObject({ code: "NOT_FOUND" });
        });
    });
});
