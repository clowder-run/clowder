import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    clusters,
    kubernetesClusters,
    projects,
    resourceGroups,
    resources,
} from "@clowder/db/schema/index";
import { asc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import YAML from "yaml";
import { parseManifests } from "../../packages/kubernetes/src/manifests";
import { containerEnv } from "../../packages/kubernetes/src/references";
import { resourceEnv } from "../../packages/uncloud/src/compose";
import type { Context } from "../../packages/api/src/context";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { summarizeVersion, templates } from "../../packages/api/src/templates";
import {
    composeServiceVariables,
    interpolateCompose,
    resourceComposePrefix,
} from "../../packages/uncloud/src/compose";
import {
    referencedResourceIds,
    referenceTargets,
    resolveReferences,
} from "../../packages/workflows/src/references";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

// Create every template through the API, then resolve each resource's Variables the way a deploy
// does: a service `environment` value that comes out empty means the container starts without it.
describe("creating every template (PostgreSQL)", () => {
    const databaseName = `clowder_template_create_${randomUUID().replaceAll("-", "")}`;
    const clusterId = randomUUID();
    const projectId = randomUUID();

    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;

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

        // SAFETY: createResource reads only identity and active organization from the session.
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
        await db.insert(projects).values({ id: projectId, clusterId, name: "Apps" });
    });

    afterAll(async () => {
        await db?.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    it.each(
        templates.flatMap(({ appId, versions }) =>
            Object.keys(versions).map((version) => ({ appId, version })),
        ),
    )("$appId@$version deploys with every variable set", async ({ appId, version }) => {
        const files = templates.find((template) => template.appId === appId)!.versions[version]!;

        const variables = Object.fromEntries(
            summarizeVersion(files).required.map((key) => [key, "required-value"]),
        );

        const app = await call(
            resourcesRouter.createResource,
            { projectId, name: `${appId} ${version}`, template: { appId, version, variables } },
            { context },
        );

        const companionCount = Object.keys(files.companions).length;
        let created = [app!];

        // Only a template with companions gets a group; a lone resource stays ungrouped.
        if (companionCount === 0) expect(app!.groupId).toBeNull();
        else {
            const [group] = await db
                .select()
                .from(resourceGroups)
                .where(eq(resourceGroups.id, app!.groupId!));

            expect(group).toMatchObject({ projectId, name: `${appId} ${version}` });

            created = await db
                .select()
                .from(resources)
                .where(eq(resources.groupId, app!.groupId!))
                .orderBy(asc(resources.createdAt));

            expect(created).toHaveLength(1 + companionCount);
            // Deploys go in this order, and the app creates the volumes its companions share.
            expect(created[0]!.id).toBe(app!.id);
        }

        const empty = await Promise.all(
            created.map(async (resource) => {
                const env = resourceEnv(resource);
                const targets = await referenceTargets(db, clusterId, referencedResourceIds(env));
                const references = resolveReferences(env, targets, undefined, resource.id);

                const resolved = composeServiceVariables(
                    resource.draftSpec!,
                    env,
                    resourceComposePrefix(resource),
                    undefined,
                    references,
                );

                // A shared volume is one the app declares, under its name on the cluster.
                const { volumes } = YAML.parse(
                    interpolateCompose(
                        resource.draftSpec!,
                        env,
                        resourceComposePrefix(resource),
                        undefined,
                        references,
                    ),
                );

                const own = Object.keys(YAML.parse(app!.draftSpec!).volumes ?? {});

                for (const [key, volume] of Object.entries<{ name?: string } | null>(volumes ?? {}))
                    if (volume?.name) {
                        expect(volume.name).toBe(`${app!.slug}-${key}`);
                        expect(own).toContain(key);
                    }

                return Object.entries(resolved).flatMap(([key, value]) =>
                    value.trim() ? [] : [`${resource.name}: ${key}`],
                );
            }),
        );

        expect(empty.flat()).toEqual([]);
    });
});

describe("creating templates on Kubernetes (PostgreSQL)", () => {
    const databaseName = `clowder_template_k8s_${randomUUID().replaceAll("-", "")}`;
    const projectId = randomUUID();
    const bareProjectId = randomUUID();

    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;

    beforeAll(async () => {
        vi.stubEnv("APP_SECRET", "kubernetes-template-test-secret-32-bytes");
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

        // SAFETY: createResource reads only identity and active organization from the session.
        context = {
            db,
            session: { user: { id: "owner" }, session: { activeOrganizationId: organizationId } },
        } as Context;

        // One cluster with a default StorageClass, one without.
        for (const [id, volumes] of [
            [projectId, true],
            [bareProjectId, false],
        ] as const) {
            const clusterId = randomUUID();

            await db
                .insert(clusters)
                .values({ id: clusterId, name: id, organizationId, kind: "kubernetes" });
            await db.insert(kubernetesClusters).values({
                clusterId,
                server: "https://127.0.0.1:6443",
                token: "token",
                capabilities: {
                    exec: true,
                    volumes,
                    gateways: false,
                    ingress: false,
                    observability: false,
                    workloads: false,
                },
            });
            await db.insert(projects).values({ id, clusterId, name: "Apps" });
        }
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await db?.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin?.$client.end();
    });

    const create = (project: string, appId: string, version: string) =>
        call(
            resourcesRouter.createResource,
            { projectId: project, name: appId, template: { appId, version } },
            { context },
        );

    it("creates a database as manifests with its engine and generated credentials", async () => {
        const resource = await create(projectId, "postgresql", "18");

        expect(resource).toMatchObject({
            type: "manifests",
            settings: { engine: "postgresql" },
            groupId: null,
        });
        expect(resource!.icon).toMatch(/^data:image\/svg\+xml/u);

        const env = Object.fromEntries(
            containerEnv(parseManifests(resource!.draftSpec!)).map(({ entry }) => [
                entry.name,
                entry.value,
            ]),
        );

        expect(env).toMatchObject({ POSTGRES_USER: "postgres", POSTGRES_DB: "app" });
        expect(env.POSTGRES_PASSWORD).toMatch(/^[A-Za-z0-9+/]{32}$/u);
        expect(resource!.draftSpec).not.toContain("{{");
    });

    it("refuses a version without k8s.yaml and a database without volumes", async () => {
        await expect(create(projectId, "ntfy", "latest")).rejects.toMatchObject({
            code: "BAD_REQUEST",
        });
        await expect(create(bareProjectId, "postgresql", "18")).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
        });
    });

    it("marks which versions run on Kubernetes", async () => {
        const listed = await call(resourcesRouter.listTemplates, undefined, { context });

        const kinds = (appId: string) =>
            listed.find((template) => template.appId === appId)?.versions[0]?.kubernetes;

        expect(kinds("postgresql")).toBe(true);
        expect(kinds("ntfy")).toBe(false);
    });
});
