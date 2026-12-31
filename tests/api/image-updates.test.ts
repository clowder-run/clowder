import { clearCache } from "../../packages/cache/src";
import * as guarded from "@clowder/s3/guarded-request";
import { createDb } from "@clowder/db";
import {
    deployments,
    clusters,
    member as members,
    memberGrants,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { mayBuild } from "@clowder/uncloud/build-spec";
import {
    literalImages,
    pullableImages,
    replaceImage,
    withPulledImages,
} from "@clowder/uncloud/compose-images";
import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { followsTag } from "../../packages/api/src/image-pulls";
import { newerTag } from "../../packages/api/src/image-updates";
import { parseImageReference } from "../../packages/config/src/image-reference";
import { listImageTags } from "../../packages/api/src/registry";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

const request = vi.spyOn(guarded, "guardedHttpsRequest");

describe("the newest release in a series", () => {
    const newest = (image: string, tags: string[], database?: boolean) =>
        newerTag(parseImageReference(image)!, tags, database);

    it.each([
        ["nginx:1.27.2", ["1.27.10", "1.29.0", "2.0.0", "1.30.0-rc1", "latest"], "1.29.0"],
        ["nginx:1.27.2-alpine", ["1.29.0", "1.28.0-alpine", "1.29.0-alpine3.20"], "1.28.0-alpine"],
        ["traefik:v3.1", ["v3.4", "3.5", "v3.4.1", "v4.0"], "v3.4"],
        // Below 1.0 a minor version may break things.
        ["ghcr.io/acme/app:0.4.1", ["0.4.9", "0.5.0"], "0.4.9"],
        // A date in place of a version.
        ["alpine:3.20.1", ["3.20.3", "3.20240329.0"], "3.20.3"],
    ])("offers for %s from %j", (image, tags, expected) => {
        expect(newest(image, tags)).toBe(expected);
    });

    it.each([
        ["mysql:8.0.36", ["8.0.40", "8.4.13", "9.0.0"], "8.0.40"],
        ["mariadb:11.4.2", ["11.4.5", "11.8.10"], "11.4.5"],
        ["postgres:18.1-alpine", ["18.3-alpine", "19.0-alpine"], "18.3-alpine"],
        ["postgres:9.5.3", ["9.5.25", "9.6.24"], "9.5.25"],
        ["mongo:8.0", ["8.3"], null],
        ["nats:2.11.8-alpine", ["2.11.9-alpine", "2.12.1-alpine"], "2.11.9-alpine"],
        ["greptime/greptimedb:v1.2.0", ["v1.2.1", "v1.3.3"], "v1.2.1"],
    ])("stays in a database's series: %s", (image, tags, expected) => {
        expect(newest(image, tags)).toBe(expected);
    });

    it("treats any image of a database resource like one", () => {
        expect(newest("acme/store:1.2.3", ["1.2.4", "1.3.0"])).toBe("1.3.0");
        expect(newest("acme/store:1.2.3", ["1.2.4", "1.3.0"], true)).toBe("1.2.4");
    });

    it.each([
        ["nginx:latest", ["1.29.0"]],
        ["postgres:18", ["19"]],
        ["nginx:1.29.0", ["1.28.0", "1.29.0"]],
        ["acme/app:1.0.0-rc.1", ["1.0.0-rc.2"]],
        ["linuxserver/sonarr:4.0.10.2544-ls260", ["4.0.11.2680-ls260"]],
        ["ubuntu:22.04", ["22.10"]],
    ])("offers nothing for %s", (image, tags) => {
        expect(newest(image, tags)).toBeNull();
    });
});

describe("changing an image in a Compose file", () => {
    const compose = `# Keep me
services:
    web:   # and me
        image:    "nginx:1.27.2"   # pinned
        command: a very long line that a formatter would fold because it goes on and on and on
    worker: { image: nginx:1.27.2 }
`;

    it("touches nothing else", () => {
        expect(replaceImage(compose, "web", "nginx:1.27.2", "nginx:1.29.0")).toBe(
            compose.replace('"nginx:1.27.2"', '"nginx:1.29.0"'),
        );
        expect(replaceImage(compose, "worker", "nginx:1.27.2", "nginx:1.29.0")).toBe(
            compose.replace("{ image: nginx:1.27.2 }", "{ image: nginx:1.29.0 }"),
        );
        expect(replaceImage(compose, "web", "nginx:1.26.0", "nginx:1.29.0")).toBeNull();
    });

    it("leaves out images that aren't the service's own text", () => {
        expect(
            literalImages(`x-base: &base
  image: nginx:1.27.2
services:
  shared: &shared
    image: nginx:1.27.2
  anchored:
    image: &image nginx:1.27.2
  alias:
    image: *image
  merged:
    <<: *base
  variable:
    image: nginx:\${TAG}
  built:
    build: .
    image: acme/app:1.2.3
  own:
    image: nginx:1.27.2
`),
        ).toEqual([{ service: "own", image: "nginx:1.27.2" }]);
        expect(literalImages("services: [")).toEqual([]);
    });
});

describe("tags that move to newer images", () => {
    it.each([
        ["nginx", true],
        ["nginx:1.27-alpine", true],
        ["ghcr.io/acme/app:main", true],
        ["nginx:1.27.2", false],
        ["postgres:18-alpine", true],
        ["postgres:9.5", true],
        ["postgres:9", false],
        ["postgres:latest", false],
        ["mysql:8.0", true],
        ["mysql:8", false],
        ["redis:alpine", false],
        [`nginx:latest@sha256:${"a".repeat(64)}`, false],
    ])("%s: %s", (image, follows) => {
        expect(followsTag(parseImageReference(image)!)).toBe(follows);
    });

    it("leaves a policy that a variable decides alone", () => {
        expect(
            pullableImages("services:\n  a:\n    image: a\n    pull_policy: ${POLICY:-never}\n"),
        ).toEqual([]);
        expect(
            mayBuild("services:\n  a:\n    image: a\n    build: .\n    pull_policy: ${P:-build}\n"),
        ).toBe(true);
        expect(mayBuild("services:\n  a:\n    image: a\n")).toBe(false);
    });

    it("pulls in the shipped file only what a registry can have", () => {
        const file = "services:\n  a:\n    image: a\n  b:\n    image: b\n    pull_policy: never\n";

        expect(pullableImages(file)).toEqual([{ service: "a", image: "a" }]);
        expect(withPulledImages(file, ["a", "gone"])).toBe(
            "services:\n  a:\n    image: a\n    pull_policy: always\n  b:\n    image: b\n    pull_policy: never\n",
        );
    });
});

/** Answers like a registry with `pages` of tags, after asking for a token. */
function registry(...pages: string[][]) {
    request.mockImplementation(async (url, _method, headers) => {
        if (url.host === "auth.test")
            return { status: 200, headers: {}, text: JSON.stringify({ token: "t" }) };

        if (!headers.Authorization)
            return {
                status: 401,
                headers: { "www-authenticate": 'Bearer realm="https://auth.test/token"' },
                text: "",
            };

        const page = Number(url.searchParams.get("last") ?? 0);

        return {
            status: 200,
            headers:
                page + 1 < pages.length
                    ? { link: `<${url.pathname}?last=${page + 1}&n=1000>; rel="next"` }
                    : {},
            text: JSON.stringify({ tags: pages[page] }),
        };
    });
}

describe("listing tags", () => {
    it("follows the pages, and gives up rather than miss the newest", async () => {
        registry(["1.0.0"], ["1.1.0"], ["1.2.0"]);
        await expect(listImageTags("ghcr.io/acme/app:1.0.0")).resolves.toEqual([
            "1.0.0",
            "1.1.0",
            "1.2.0",
        ]);

        registry(...Array.from({ length: 11 }, (_, index) => [`1.${index}.0`]));
        await expect(listImageTags("ghcr.io/acme/app:1.0.0")).rejects.toThrow("too many tags");
    });

    it("goes on after a full page without a link", async () => {
        const page = Array.from({ length: 1000 }, (_, index) => `1.0.${index}`);

        request.mockImplementation(async (url) => ({
            status: 200,
            headers: {},
            text: JSON.stringify({ tags: url.searchParams.get("last") ? ["1.1.0"] : page }),
        }));

        const tags = await listImageTags("ghcr.io/acme/app:1.0.0");

        expect(tags).toHaveLength(1001);
        expect(request.mock.lastCall![0].searchParams.get("last")).toBe("1.0.999");
    });

    it("never follows a page to another host", async () => {
        request.mockClear();
        request.mockImplementation(async () => ({
            status: 200,
            headers: { link: '<https://evil.test/v2/x/tags/list?last=1.0.0>; rel="next"' },
            text: JSON.stringify({ tags: [] }),
        }));
        await expect(listImageTags("ghcr.io/acme/app:1.0.0")).rejects.toThrow();
        expect(new Set(request.mock.calls.map(([url]) => url.host))).toEqual(new Set(["ghcr.io"]));
    });
});

type ImageStore = { containerdStore: boolean; images: { Id: string; RepoDigests: string[] }[] };

describe("image updates of a project", () => {
    const databaseName = `clowder_images_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();
    const compose = "services:\n  web:\n    image: ghcr.io/acme/app:1.0.0 # keep\n";
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let owner: Context;
    let reader: Context;

    const signedIn = (userId: string, organizationId: string) =>
        // SAFETY: authorization only reads identity and active organization.
        ({
            db,
            session: {
                user: { id: userId },
                session: { activeOrganizationId: organizationId },
            },
        }) as Context;

    async function resource(values: Partial<typeof resources.$inferInsert> = {}) {
        const id = randomUUID();

        await db.insert(resources).values({
            id,
            name: "web",
            projectId,
            environmentId: projectId,
            spec: compose,
            draftSpec: compose,
            ...values,
        });

        return id;
    }

    const list = (context = owner) =>
        call(resourcesRouter.listImageUpdates, { projectId }, { context });

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const organizationId = await insertUserWithOrganization(db, "owner", "Owner", "o@x.test");
        await insertUserWithOrganization(db, "ana", "Ana", "ana@x.test");
        await db.insert(clusters).values({
            id: clusterId,
            name: "prod",
            organizationId,
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "token",
        });
        await db.insert(projects).values({ id: projectId, name: "Shop", clusterId });

        const memberId = randomUUID();
        await db.insert(members).values({
            id: memberId,
            organizationId,
            userId: "ana",
            role: "member",
            createdAt: new Date(),
        });
        // Joining comes with a grant for everything.
        await db.delete(memberGrants);
        await db
            .insert(memberGrants)
            .values({ memberId, permissions: { resources: ["read"] }, projectId });

        owner = signedIn("owner", organizationId);
        reader = signedIn("ana", organizationId);
    }, 60_000);

    afterAll(async () => {
        await db?.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin.$client.end();
        request.mockRestore();
    });

    beforeEach(async () => {
        await db.delete(resources);
        await clearCache();
        registry(["1.0.0", "1.2.0", "2.0.0"]);
    });

    it("lists them, and stages the one that's picked", async () => {
        const id = await resource();

        const update = {
            service: "web",
            from: "ghcr.io/acme/app:1.0.0",
            to: "ghcr.io/acme/app:1.2.0",
        };

        await expect(list()).resolves.toEqual([{ kind: "tag", resourceId: id, ...update }]);
        await call(
            resourcesRouter.updateImage,
            { projectId, resourceId: id, ...update },
            { context: owner },
        );

        const [saved] = await db.select().from(resources).where(eq(resources.id, id));

        expect(saved).toMatchObject({
            spec: compose,
            draftSpec: compose.replace("1.0.0", "1.2.0"),
        });
        await expect(list()).resolves.toEqual([]);
    });

    it("only takes the image it offered, over the one it offered it for", async () => {
        const id = await resource();

        for (const change of [
            { to: "evil/app:1.2.0" },
            { to: "ghcr.io/acme/app:2.0.0" },
            { from: "ghcr.io/acme/app:0.9.0" },
        ])
            await expect(
                call(
                    resourcesRouter.updateImage,
                    {
                        projectId,
                        resourceId: id,
                        service: "web",
                        from: "ghcr.io/acme/app:1.0.0",
                        to: "ghcr.io/acme/app:1.2.0",
                        ...change,
                    },
                    { context: owner },
                ),
            ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("skips what a push would replace, and what's about to go", async () => {
        const git = {
            repositoryUrl: "https://example.test/a.git",
            branch: "main",
            path: "compose.yaml",
            revision: "a".repeat(40),
            message: "",
            blob: "",
            tree: "",
            autoDeploy: true,
            watchPath: ".",
        };

        await resource({ gitSource: git });
        await resource({ pendingDelete: true });
        await resource({ type: "manifests" });
        // Emptied on purpose, so what's deployed must not come back.
        await resource({ draftSpec: "" });
        await expect(list()).resolves.toEqual([]);

        // Clowder keeps this one's Compose file, so the change stays.
        await resource({ gitSource: { ...git, app: true } });
        await expect(list()).resolves.toHaveLength(1);
    });

    it("offers nothing to who can't change it, or while the registry is down", async () => {
        const id = await resource();

        await expect(list(reader)).resolves.toEqual([]);
        await expect(
            call(
                resourcesRouter.updateImage,
                { projectId, resourceId: id, service: "web", from: "a", to: "b" },
                { context: reader },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        request.mockRejectedValue(new Error("down"));
        await expect(list()).resolves.toEqual([]);
    });

    describe("newer images under the same tag", () => {
        const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
        const latest = "services:\n  web:\n    image: ghcr.io/acme/app\n";

        const container = (letter: string) => ({
            Image: digest(letter),
            Config: { Image: "ghcr.io/acme/app:latest" },
            State: { Running: true },
        });

        let running = container("a");
        let store: ImageStore;
        let slug: string;

        let others: {
            name: string;
            containers: { machineId: string; container: typeof running }[];
        }[] = [];

        const sidecar = createServer((request, response) => {
            const items =
                request.url === "/api/v1/services"
                    ? [
                          {
                              name: `${slug}-web`,
                              containers: [{ machineId: "m", container: running }],
                          },
                          ...others,
                      ]
                    : [{ metadata: { machineId: "m" }, ...store }];

            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ items }));
        });

        async function deployed(values: Partial<typeof resources.$inferInsert> = {}) {
            const id = await resource({ spec: latest, draftSpec: latest, ...values });
            const [row] = await db.select().from(resources).where(eq(resources.id, id));
            slug = row!.slug;

            const deploymentId = randomUUID();

            await db.insert(deployments).values({
                id: deploymentId,
                jobId: deploymentId,
                clusterId,
                resourceId: id,
                name: "DeployResource",
                status: "ready",
                spec: latest,
            });
            await db.insert(resourceDeploymentInputs).values({ deploymentId, prefix: slug });

            return id;
        }

        const pull = (resourceId: string, context = owner) =>
            call(
                resourcesRouter.updateImage,
                { projectId, resourceId, service: "web", from: "ghcr.io/acme/app" },
                { context },
            );

        const queued = (resourceId: string) =>
            db
                .select()
                .from(deployments)
                .where(
                    and(eq(deployments.resourceId, resourceId), eq(deployments.status, "queued")),
                );

        const saved = async (id: string) =>
            (await db.select().from(resources).where(eq(resources.id, id)))[0];

        beforeAll(async () => {
            await new Promise<void>((done) => sidecar.listen(0, "127.0.0.1", done));
            // SAFETY: a server listening on a port has an address with one.
            const { port } = sidecar.address() as AddressInfo;

            await db.update(clusters).set({ sidecarUrl: `http://127.0.0.1:${port}` });
        });

        afterAll(() => {
            sidecar.close();
        });

        beforeEach(() => {
            running = container("a");
            others = [];
            store = { containerdStore: true, images: [] };
            request.mockImplementation(async () => ({
                status: 200,
                headers: { "docker-content-digest": digest("b") },
                text: "",
            }));
        });

        it("stages it, and the next deploy pulls, without touching the Compose file", async () => {
            const id = await deployed();

            await expect(list()).resolves.toEqual([
                { kind: "pull", resourceId: id, service: "web", from: "ghcr.io/acme/app" },
            ]);
            await pull(id);
            await expect(queued(id)).resolves.toEqual([]);
            await expect(saved(id)).resolves.toMatchObject({
                draftSpec: latest,
                draftPulls: [{ service: "web", from: "ghcr.io/acme/app" }],
            });
            await expect(list()).resolves.toEqual([]);

            await call(resourcesRouter.deploy, { projectId, resourceId: id }, { context: owner });
            await expect(queued(id)).resolves.toMatchObject([
                { spec: latest, metadata: { pull: ["web"] } },
            ]);
            await expect(saved(id)).resolves.toMatchObject({ draftPulls: null });
        });

        it("is forgotten when discarded", async () => {
            const id = await deployed();

            await pull(id);
            await call(
                resourcesRouter.discardChanges,
                { projectId, resourceIds: [id] },
                { context: owner },
            );
            await expect(saved(id)).resolves.toMatchObject({ draftPulls: null });
        });

        it.each([
            ["may not pull anymore", `${latest}    pull_policy: never\n`],
            ["has another image", latest.replace("app", "app:edge")],
            ["is gone", latest.replace("web", "api")],
        ])("forgets the pull of a service that %s", async (_, draftSpec) => {
            const id = await deployed();

            await pull(id);
            await db.update(resources).set({ draftSpec }).where(eq(resources.id, id));
            await expect(
                call(
                    resourcesRouter.getPendingChanges,
                    { projectId, resourceId: id },
                    { context: owner },
                ),
            ).resolves.toMatchObject({ pulls: [] });
            await call(resourcesRouter.deploy, { projectId, resourceId: id }, { context: owner });

            const [deployment] = await queued(id);

            expect(deployment?.metadata).not.toHaveProperty("pull");
        });

        it("finds what runs under the deployed prefix while another one is staged", async () => {
            const id = await deployed({ settings: { prefixNames: false } });

            await expect(list()).resolves.toHaveLength(1);
            await expect(pull(id)).resolves.toEqual({ id });
        });

        it.each(["queued", "ready"] as const)(
            "doesn't stage what a %s deploy pulls meanwhile",
            async (status) => {
                const id = await deployed();

                request.mockImplementation(async () => {
                    // Starts, or even finishes, while the registry is asked.
                    const deploymentId = randomUUID();
                    await db.insert(deployments).values({
                        id: deploymentId,
                        jobId: deploymentId,
                        clusterId,
                        resourceId: id,
                        name: "DeployResource",
                        status,
                        finishedAt: status === "ready" ? new Date() : null,
                        spec: latest,
                    });
                    await db
                        .insert(resourceDeploymentInputs)
                        .values({ deploymentId, prefix: slug });

                    return {
                        status: 200,
                        headers: { "docker-content-digest": digest("b") },
                        text: "",
                    };
                });
                await expect(pull(id)).rejects.toMatchObject({
                    message: expect.stringContaining("just deployed"),
                });
                await expect(saved(id)).resolves.toMatchObject({ draftPulls: null });
            },
        );

        it("offers nothing when it runs the newest, or that can't be told", async () => {
            const id = await deployed();

            running.Image = digest("b");
            await expect(list()).resolves.toEqual([]);

            // Docker's older store names images itself.
            running.Image = digest("c");
            store = { containerdStore: false, images: [{ Id: digest("c"), RepoDigests: [] }] };
            await expect(list()).resolves.toEqual([]);

            store.images[0]!.RepoDigests = [`ghcr.io/acme/app@${digest("b")}`];
            await expect(list()).resolves.toEqual([]);
            await expect(pull(id)).rejects.toMatchObject({ code: "CONFLICT" });

            store.images[0]!.RepoDigests = [`ghcr.io/acme/app@${digest("a")}`];
            await expect(list()).resolves.toHaveLength(1);

            // Started before the image was changed to this one.
            running.Config.Image = "ghcr.io/acme/old";
            await expect(list()).resolves.toEqual([]);
        });

        it("asks the registry again before it pulls", async () => {
            const id = await deployed();
            await expect(list()).resolves.toHaveLength(1);

            running.Image = digest("d");
            request.mockImplementation(async () => ({
                status: 200,
                headers: { "docker-content-digest": digest("d") },
                text: "",
            }));
            await expect(pull(id)).rejects.toMatchObject({
                message: "It already runs the newest image of its tag.",
            });
        });

        it("believes new containers over what the registry said before", async () => {
            await deployed();
            await expect(list()).resolves.toHaveLength(1);

            // A deploy pulled an image that's newer still.
            running.Image = digest("d");
            request.mockImplementation(async () => ({
                status: 200,
                headers: { "docker-content-digest": digest("d") },
                text: "",
            }));
            await expect(list()).resolves.toEqual([]);
        });

        it("says when the registry can't be asked", async () => {
            const id = await deployed();

            request.mockRejectedValue(new Error("down"));
            await expect(pull(id)).rejects.toMatchObject({ code: "BAD_GATEWAY" });
        });

        it("only asks the registry of the service it pulls", async () => {
            const compose = `${latest}  worker:\n    image: down.test/worker\n`;
            const id = await deployed({ spec: compose, draftSpec: compose });

            others = [
                {
                    name: `${slug}-worker`,
                    containers: [
                        {
                            machineId: "m",
                            container: { ...running, Config: { Image: "down.test/worker" } },
                        },
                    ],
                },
            ];
            request.mockImplementation(async (url) => {
                if (url.host === "down.test") throw new Error("down");

                return { status: 200, headers: { "docker-content-digest": digest("b") }, text: "" };
            });
            await expect(pull(id)).resolves.toEqual({ id });
        });

        it("stages next to other changes", async () => {
            const draftSpec = `${latest}    restart: always\n`;
            const id = await deployed({ draftSpec });

            await expect(list()).resolves.toHaveLength(1);
            await pull(id);
            await expect(saved(id)).resolves.toMatchObject({
                draftSpec,
                draftPulls: [{ service: "web", from: "ghcr.io/acme/app" }],
            });
        });

        it("offers it to who may edit resources", async () => {
            const id = await deployed();

            await expect(list(reader)).resolves.toEqual([]);
            await expect(pull(id, reader)).rejects.toMatchObject({ code: "FORBIDDEN" });

            await db.update(memberGrants).set({ permissions: { resources: ["read", "write"] } });
            await expect(list(reader)).resolves.toHaveLength(1);
        });
    });
});
