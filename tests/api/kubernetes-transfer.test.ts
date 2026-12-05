import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    clusters,
    deployments,
    projects,
    resourceGroups,
    resources,
} from "@clowder/db/schema/index";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { parseManifests } from "../../packages/kubernetes/src/manifests";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

describe("moving and copying Kubernetes resources (PostgreSQL)", () => {
    const databaseName = `clowder_k8s_transfer_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const otherClusterId = randomUUID();
    const uncloudClusterId = randomUUID();
    const projectId = randomUUID();
    const siblingProjectId = randomUUID();
    const otherClusterProjectId = randomUUID();
    const uncloudProjectId = randomUUID();

    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;

    const manifests = (id: string) => `apiVersion: apps/v1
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
            containers:
                - name: web
                  image: nginx
---
apiVersion: v1
kind: Service
metadata:
    name: web
spec:
    selector:
        app: web
        clowder.run/resource: ${id}
`;

    const resource = async (project: string, type: string, spec: (id: string) => string) => {
        const id = randomUUID();

        const [row] = await db
            .insert(resources)
            .values({ id, projectId: project, name: "web", type, draftSpec: spec(id) })
            .returning();

        return row!;
    };

    const stored = async (id: string) =>
        (await db.select().from(resources).where(eq(resources.id, id)))[0];

    const deploy = async (resourceId: string) => {
        const id = randomUUID();

        await db.insert(deployments).values({
            id,
            jobId: id,
            clusterId,
            resourceId,
            name: "DeployResource",
            status: "ready",
        });
    };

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

        // SAFETY: these procedures read only identity and active organization from the session.
        context = {
            db,
            session: { user: { id: "owner" }, session: { activeOrganizationId: organizationId } },
        } as Context;

        await db.insert(clusters).values([
            { id: clusterId, name: "k3s", organizationId, kind: "kubernetes" },
            { id: otherClusterId, name: "gke", organizationId, kind: "kubernetes" },
            {
                id: uncloudClusterId,
                name: "Uncloud",
                organizationId,
                sidecarUrl: "http://127.0.0.1:9",
                sidecarToken: "t",
            },
        ]);
        await db.insert(projects).values([
            { id: projectId, clusterId, name: "Shop" },
            { id: siblingProjectId, clusterId, name: "Jobs" },
            { id: otherClusterProjectId, clusterId: otherClusterId, name: "Elsewhere" },
            { id: uncloudProjectId, clusterId: uncloudClusterId, name: "Compose" },
        ]);
    });

    afterEach(async () => {
        await db.delete(deployments);
        await db.delete(resources);
        await db.delete(resourceGroups);
    });

    afterAll(async () => {
        await db?.$client.end();

        if (admin) {
            await dropTestDatabase(admin, databaseName);
            await admin.$client.end();
        }
    });

    it("copies into another project as a draft that keeps its object names", async () => {
        const original = await resource(projectId, "manifests", manifests);
        await deploy(original.id);

        const copy = await call(
            resourcesRouter.copyResource,
            {
                projectId,
                resourceId: original.id,
                toProjectId: siblingProjectId,
                name: "web",
            },
            { context },
        );

        // Its own resource label, so its external Service picks its own pods.
        expect(copy).toMatchObject({
            projectId: siblingProjectId,
            type: "manifests",
            spec: null,
            draftSpec: manifests(copy.id),
        });
    });

    it("points manifests that name their project's namespace at the new project's", async () => {
        const named = () =>
            `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: web\n  namespace: clowder-${projectId}\n`;

        const original = await resource(projectId, "manifests", named);
        const retargeted = named().replace(projectId, siblingProjectId);

        const copy = await call(
            resourcesRouter.copyResource,
            { projectId, resourceId: original.id, toProjectId: siblingProjectId, name: "web" },
            { context },
        );

        const moved = await call(
            resourcesRouter.moveResource,
            { projectId, resourceId: original.id, toProjectId: siblingProjectId },
            { context },
        );

        expect([copy.draftSpec, moved.draftSpec]).toEqual([retargeted, retargeted]);
    });

    it("renames the objects of a copy in its own project, so they don't clash", async () => {
        const original = await resource(projectId, "manifests", manifests);

        const copy = await call(
            resourcesRouter.copyResource,
            { projectId, resourceId: original.id, toProjectId: projectId, name: "web copy" },
            { context },
        );

        const prefix = copy.slug;

        expect(copy.slug).toMatch(/^web-copy-[a-z0-9]{6}$/u);
        expect(copy.draftSpec).toContain(`app: ${prefix}-web`);
        expect(copy.draftSpec).toContain(`clowder.run/resource: ${copy.id}`);
        expect(parseManifests(copy.draftSpec!).map((object) => object.metadata.name)).toEqual([
            `${prefix}-web`,
            `${prefix}-web`,
        ]);
    });

    it("refuses a copy in its own project when its manifests can't be renamed", async () => {
        const original = await resource(projectId, "manifests", () => "kind: Service\n");

        await expect(
            call(
                resourcesRouter.copyResource,
                { projectId, resourceId: original.id, toProjectId: projectId, name: "web copy" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("never moves or copies between Uncloud and Kubernetes", async () => {
        const manifestsResource = await resource(projectId, "manifests", manifests);
        const compose = await resource(uncloudProjectId, "compose", () => "services: {}\n");

        for (const [from, resourceId, toProjectId] of [
            [projectId, manifestsResource.id, uncloudProjectId],
            [uncloudProjectId, compose.id, projectId],
        ]) {
            const input = { projectId: from!, resourceId: resourceId!, toProjectId: toProjectId! };

            for (const transfer of [
                () => call(resourcesRouter.moveResource, input, { context }),
                () => call(resourcesRouter.copyResource, { ...input, name: "web" }, { context }),
            ])
                await expect(transfer()).rejects.toMatchObject({
                    code: "BAD_REQUEST",
                    message:
                        "Resources can't be moved or copied between Uncloud and Kubernetes clusters.",
                });
        }

        expect((await stored(manifestsResource.id))?.projectId).toBe(projectId);
        expect((await stored(compose.id))?.projectId).toBe(uncloudProjectId);
    });

    it("refuses to move a deployed resource, even within its cluster", async () => {
        const live = await resource(projectId, "manifests", manifests);
        await deploy(live.id);

        await expect(
            call(
                resourcesRouter.moveResource,
                { projectId, resourceId: live.id, toProjectId: siblingProjectId },
                { context },
            ),
        ).rejects.toMatchObject({
            code: "CONFLICT",
            message: "Copy it into the other project, deploy the copy, then delete this one.",
        });
        expect((await stored(live.id))?.projectId).toBe(projectId);
    });

    it("refuses to move a deployed resource whose deployments were removed", async () => {
        const live = await resource(projectId, "manifests", manifests);
        await db.update(resources).set({ spec: live.draftSpec }).where(eq(resources.id, live.id));

        await expect(
            call(
                resourcesRouter.moveResource,
                { projectId, resourceId: live.id, toProjectId: siblingProjectId },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("moves a draft to another project", async () => {
        const draft = await resource(projectId, "manifests", manifests);

        for (const toProjectId of [siblingProjectId, otherClusterProjectId])
            expect(
                await call(
                    resourcesRouter.moveResource,
                    {
                        projectId: (await stored(draft.id))!.projectId!,
                        resourceId: draft.id,
                        toProjectId,
                    },
                    { context },
                ),
            ).toMatchObject({ id: draft.id, projectId: toProjectId, draftSpec: draft.draftSpec });
    });

    it("keeps a referenced draft on its cluster", async () => {
        const draft = await resource(projectId, "manifests", manifests);

        await resource(
            siblingProjectId,
            "manifests",
            () => `apiVersion: v1
kind: Pod
metadata:
    name: reader
spec:
    containers:
        - name: reader
          image: busybox
          env:
              - name: URL
                value: "{{ ${draft.id}.URL }}"
`,
        );

        await expect(
            call(
                resourcesRouter.moveResource,
                { projectId, resourceId: draft.id, toProjectId: otherClusterProjectId },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
    });
    it("copies a group whose members read each other's copies", async () => {
        const api = await resource(projectId, "manifests", manifests);

        const reader = (id: string) => `apiVersion: v1
kind: Pod
metadata:
    name: reader
spec:
    containers:
        - name: reader
          image: busybox
          env:
              - name: URL
                value: "{{ ${id}.URL }}"
`;

        const worker = await resource(projectId, "manifests", () => reader(api.id));

        const group = await call(
            resourcesRouter.createGroup,
            { projectId, name: "Backend", resourceIds: [api.id, worker.id] },
            { context },
        );

        const copy = await call(
            resourcesRouter.copyGroup,
            { projectId, groupId: group.id, toProjectId: siblingProjectId, name: "Backend" },
            { context },
        );

        const copies = await db.select().from(resources).where(eq(resources.groupId, copy.id));
        const apiCopy = copies.find((row) => row.draftSpec?.startsWith("apiVersion: apps/v1"));
        const workerCopy = copies.find((row) => row.id !== apiCopy?.id);

        expect(workerCopy?.draftSpec).toBe(reader(apiCopy!.id));
    });
});
