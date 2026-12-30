import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    clusters,
    deployments,
    environments,
    gitConnections,
    projects,
    resources,
} from "@clowder/db/schema/index";
import { eq, isNotNull } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import * as git from "../../packages/api/src/git";
import * as provider from "../../packages/api/src/git/provider";
import { previewComment, syncPreviews } from "../../packages/api/src/git/previews";
import { watchGitSources } from "../../packages/api/src/git/watch";
import { encryptGitCredentials } from "../../packages/api/src/git/secrets";
import { environmentsRouter } from "../../packages/api/src/routers/environments";
import * as runtime from "@clowder/workflows/runtime";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

const repositoryUrl = "https://github.com/acme/shop.git";

const compose = (tag: string) =>
    `services:\n  web:\n    image: web:${tag}\n    x-ports: [shop.example.com:80/https]\n`;

const pull = { number: "12", base: "main", branch: "feature", updatedAt: new Date("2030-01-01") };

describe("pull request previews (PostgreSQL)", () => {
    const databaseName = `clowder_previews_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    const connectionId = randomUUID();
    const webId = randomUUID();
    const dbId = randomUUID();

    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;

    // Answers like a cluster that has every volume it's asked about, and records what's deleted.
    const deleted: string[] = [];

    const sidecar = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://sidecar.test");
        response.setHeader("Content-Type", "application/json");

        if (request.method === "DELETE") {
            deleted.push(decodeURIComponent(`${url.pathname}${url.search}`));
            response.writeHead(204).end();

            return;
        }

        if (url.pathname === "/api/v1/machines") {
            response.end(JSON.stringify({ items: [{ id: "m1", name: "m1", state: "Up" }] }));

            return;
        }

        const name = url.searchParams.get("names");
        response.end(JSON.stringify({ items: name ? [{ name, machineName: "m1" }] : [] }));
    });

    const pulls = vi.spyOn(provider, "listGitPullRequests");
    const files = vi.spyOn(provider, "listGitPullRequestFiles");
    const over = vi.spyOn(provider, "isGitPullRequestOver");
    const comment = vi.spyOn(provider, "commentOnGitPullRequest");
    const read = vi.spyOn(git, "readGitSources");
    const head = vi.spyOn(git, "readGitHead");
    const queue = vi.spyOn(runtime, "queueResourceDeployment");
    const cancel = vi.spyOn(runtime, "cancelDeploymentJob");

    const sync = () => syncPreviews(db, new AbortController().signal);

    const previews = () =>
        db.select().from(environments).where(isNotNull(environments.pullRequest));

    const lastComment = () => comment.mock.calls.at(-1)?.[4] ?? "";

    beforeAll(async () => {
        vi.stubEnv("APP_SECRET", "previews-integration-test-secret-at-least-32");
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

        // SAFETY: these procedures read only identity and active organization from the session.
        context = {
            db,
            session: { user: { id: "owner" }, session: { activeOrganizationId: organizationId } },
        } as Context;

        await db.insert(clusters).values({
            id: clusterId,
            name: "Main",
            organizationId,
            sidecarUrl: "http://127.0.0.1:9",
            sidecarToken: "t",
        });
        await db.insert(projects).values({ id: projectId, clusterId, name: "Shop" });
        await db.insert(gitConnections).values({
            id: connectionId,
            organizationId,
            name: "GitHub",
            provider: "github",
            serverUrl: "https://github.com",
            encryptedCredentials: encryptGitCredentials(
                { password: "token" },
                { organizationId, connectionId },
            ),
        });
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await db?.$client.end();

        if (admin) {
            await dropTestDatabase(admin, databaseName);
            await admin.$client.end();
        }
    });

    beforeEach(async () => {
        await db.delete(resources);
        await db.delete(environments).where(isNotNull(environments.pullRequest));
        await db
            .update(projects)
            .set({ previewEnvironmentId: projectId, previewsEnabledAt: new Date("2026-01-01") });
        await db.insert(resources).values([
            {
                id: dbId,
                projectId,
                environmentId: projectId,
                name: "db",
                draftSpec: "services:\n  postgres:\n    image: postgres\n",
                settings: { prefixNames: true },
            },
            {
                id: webId,
                projectId,
                environmentId: projectId,
                name: "web",
                draftSpec: compose("main"),
                settings: { prefixNames: true, env: `DB={{ ${dbId}.POSTGRES_INTERNAL_HOST }}` },
                gitConnectionId: connectionId,
                gitSource: {
                    repositoryUrl,
                    branch: "main",
                    path: "web/compose.yaml",
                    revision: "a".repeat(40),
                    message: "Main",
                    blob: "a".repeat(40),
                    tree: "a".repeat(40),
                    autoDeploy: false,
                    watchPath: "web",
                },
            },
        ]);

        pulls
            .mockReset()
            .mockImplementation(async (_account, url) => (url === repositoryUrl ? [pull] : []));
        files.mockReset().mockResolvedValue(["web/src/index.ts"]);
        over.mockReset().mockResolvedValue(false);
        head.mockReset().mockResolvedValue("b".repeat(40));
        comment.mockReset().mockResolvedValue();
        queue.mockReset().mockResolvedValue();
        cancel.mockReset().mockResolvedValue();
        read.mockReset().mockImplementation(async (repo, sources) =>
            sources.map(({ path }) => ({
                revision: "b".repeat(40),
                message: "Feature",
                path: path ?? ".",
                content: compose(repo.branch),
                blob: "b".repeat(40),
                tree: "b".repeat(40),
            })),
        );
    });

    it("forks the environment, deploys all of it on the branch, and comments once", async () => {
        await sync();
        await sync();

        const [preview, ...others] = await previews();
        expect(others).toEqual([]);
        expect(preview).toMatchObject({ name: "shop-pr-12", parentId: projectId });

        const copies = await db
            .select()
            .from(resources)
            .where(eq(resources.environmentId, preview!.id));

        expect(copies.find((copy) => copy.forkedFromId === webId)).toMatchObject({
            draftSpec: compose("feature"),
            gitSource: { branch: "feature", revision: "b".repeat(40), autoDeploy: true },
        });
        expect(copies).toHaveLength(2);
        expect(queue).toHaveBeenCalledTimes(2);
        expect(comment).toHaveBeenCalledTimes(1);
        expect(lastComment()).toContain("| web | Queued | - |");

        // Nothing about production moved.
        const [web] = await db.select().from(resources).where(eq(resources.id, webId));
        expect(web).toMatchObject({ draftSpec: compose("main"), gitSource: { branch: "main" } });
    });

    it("waits for a Compose file the branch doesn't have, and deploys it once it's back", async () => {
        const found = read.getMockImplementation()!;

        read.mockResolvedValue([new Error("Git file not found")]);
        await sync();

        const [preview] = await previews();

        const deployed = async () =>
            (
                await db
                    .select({ name: resources.name, spec: deployments.spec })
                    .from(deployments)
                    .innerJoin(resources, eq(resources.id, deployments.resourceId))
                    .where(eq(resources.environmentId, preview!.id))
            ).toSorted((a, b) => a.name.localeCompare(b.name));

        expect(await deployed()).toMatchObject([{ name: "db" }]);

        read.mockImplementation(found);
        await watchGitSources(db, new AbortController().signal);

        expect(await deployed()).toMatchObject([
            { name: "db" },
            { name: "web", spec: compose("feature") },
        ]);
    });

    it("keeps the repository and file of a copy that pins a volume", async () => {
        const [web] = await db.select().from(resources).where(eq(resources.id, webId));

        await db.insert(resources).values({
            id: randomUUID(),
            projectId,
            environmentId: projectId,
            name: "other",
            draftSpec: "services:\n  o:\n    image: o\nvolumes:\n  d:\n    name: production-d\n",
            settings: { prefixNames: true },
            gitConnectionId: connectionId,
            gitSource: {
                ...web!.gitSource!,
                repositoryUrl: "https://github.com/acme/other.git",
                autoDeploy: true,
            },
        });
        await sync();

        const [preview] = await previews();

        const copies = await db
            .select()
            .from(resources)
            .where(eq(resources.environmentId, preview!.id));

        const other = copies.find((copy) => copy.name === "other");

        // As written, so deploying it has no change to commit to the original's branch.
        expect(other).toMatchObject({
            draftSpec: expect.stringContaining("production-d"),
            gitConnectionId: connectionId,
            gitSource: { repositoryUrl: "https://github.com/acme/other.git", autoDeploy: false },
        });
    });

    it("updates the comment with the URL once deployed", async () => {
        await sync();
        await db.update(deployments).set({
            status: "ready",
            finishedAt: new Date("2030-01-02T03:04:05Z"),
            metadata: { source: "github", trigger: "poll", urls: ["https://web-1.c.uncld.dev"] },
        });
        await sync();

        expect(comment).toHaveBeenCalledTimes(2);
        expect(lastComment()).toContain(
            "| web | Ready | [web-1.c.uncld.dev](https://web-1.c.uncld.dev) | 2030-01-02 03:04 |",
        );
    });

    it("skips pull requests that change nothing here, target another branch or are stale", async () => {
        files.mockResolvedValue(["docs/readme.md", "web-old/compose.yaml"]);
        await sync();

        files.mockResolvedValue(["web/compose.yaml"]);
        pulls.mockResolvedValue([
            { ...pull, base: "develop" },
            { ...pull, updatedAt: new Date("2025-01-01") },
        ]);
        await sync();

        expect(await previews()).toEqual([]);
    });

    it("creates none while off, and keeps a preview its pull request still needs", async () => {
        await sync();
        await db.update(projects).set({ previewEnvironmentId: null });
        // Missing from the list, but the forge doesn't say it's over.
        pulls.mockResolvedValue([]);
        await sync();
        expect(await previews()).toHaveLength(1);

        await db.delete(resources);
        await db.delete(environments).where(isNotNull(environments.pullRequest));
        pulls.mockResolvedValue([pull]);
        await sync();
        expect(await previews()).toEqual([]);
    });

    it("deletes a preview and its volumes once the pull request is over", async () => {
        await sync();
        // Removal itself talks to a sidecar; with nothing left to remove only the rows go.
        const [preview] = await previews();
        await db.delete(resources).where(eq(resources.environmentId, preview!.id));
        pulls.mockResolvedValue([]);
        over.mockResolvedValue(true);
        await sync();

        expect(await previews()).toEqual([]);
        expect(lastComment()).toContain("Deleted");
    });

    it("deletes the preview's own volumes, never the one production pins by name", async () => {
        const pinned = (image: string) =>
            `services:\n  web:\n    image: ${image}\n    volumes: [data:/data]\nvolumes:\n  data:\n    name: production-data\n`;

        read.mockImplementation(async (_repo, sources) =>
            sources.map(() => ({
                revision: "b".repeat(40),
                message: "Feature",
                path: "web/compose.yaml",
                content: pinned("web:feature"),
                blob: "b".repeat(40),
                tree: "b".repeat(40),
            })),
        );
        await sync();
        // Never became healthy, but got far enough to create its volume.
        await db
            .update(deployments)
            .set({ status: "failed", progress: 50, finishedAt: new Date() });

        const [preview] = await previews();

        const copies = await db
            .select()
            .from(resources)
            .where(eq(resources.environmentId, preview!.id));

        const web = copies.find((copy) => copy.forkedFromId === webId)!;

        sidecar.listen(0, "127.0.0.1");
        await once(sidecar, "listening");
        // SAFETY: a server listening on a TCP port has an object address.
        const { port } = sidecar.address() as AddressInfo;
        await db.update(clusters).set({ sidecarUrl: `http://127.0.0.1:${port}` });
        pulls.mockResolvedValue([]);
        over.mockResolvedValue(true);

        try {
            await sync();
        } finally {
            await db.update(clusters).set({ sidecarUrl: "http://127.0.0.1:9" });
            sidecar.closeAllConnections();
            sidecar.close();
        }

        expect(await previews()).toEqual([]);
        expect(await db.$count(resources)).toBe(2);
        expect(deleted.some((path) => path.includes(`${web.slug}-data`))).toBe(true);
        expect(deleted.some((path) => path.includes(`/services/${web.slug}-web`))).toBe(true);
        expect(deleted.join()).not.toContain("production-data");
    });

    it("cancels active deployments, and keeps the preview while the cluster can't be reached", async () => {
        await sync();
        pulls.mockResolvedValue([]);
        over.mockResolvedValue(true);
        // Both ran before: their services have to be removed first.
        await db.update(deployments).set({ status: "running", progress: 5 });
        await sync();

        expect(cancel).toHaveBeenCalledTimes(2);
        expect(await previews()).toHaveLength(1);
        expect(await db.$count(resources)).toBe(4);
    });

    it("only syncs and configures environments that aren't previews", async () => {
        await sync();
        const [preview] = await previews();
        const input = { projectId, environmentId: preview!.id };

        await expect(
            call(environmentsRouter.syncEnvironment, input, { context }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
            call(environmentsRouter.setPreviewEnvironment, input, { context }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await call(
            environmentsRouter.setPreviewEnvironment,
            { projectId, environmentId: null },
            { context },
        );
        const [project] = await db.select().from(projects);
        expect(project!.previewEnvironmentId).toBeNull();
    });

    it("keeps resource names from breaking the comment's table", () => {
        expect(previewComment([{ name: "a | [b](c) @me", urls: [] }])).toContain(
            "| a &#124; &#91;b&#93;&#40;c&#41; &#64;me | Not deployed | - | - |",
        );
    });
});
