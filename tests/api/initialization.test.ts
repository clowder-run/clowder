import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import {
    clusters,
    clusterMonitoring,
    deployments,
    projects,
    resources,
} from "@clowder/db/schema/index";
import * as uncloud from "@clowder/uncloud";
import { getDeploymentWithLogs } from "@clowder/db/deployments";
import {
    listOutdatedMonitoring,
    prepareMonitoring,
    setInitializationStatus,
} from "@clowder/db/initialization";
import {
    createInitializeClusterHandler,
    MONITORING_TEMPLATE,
} from "../../packages/uncloud/src/initialize-cluster";
import { MONITORING_VERSION } from "../../packages/uncloud/src/monitoring-compose";
import { encryptMonitoringPassword } from "../../packages/uncloud/src/secrets";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Context } from "../../packages/api/src/context";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { projectsRouter } from "../../packages/api/src/routers/projects";
import { resourcesRouter } from "../../packages/api/src/routers/resources";
import { insertUserWithOrganization } from "../users";

// A healthy one-machine cluster; the sidecar's HTTP client is the only fake.
const sidecar = {
    GET: async (path: string) => {
        const response = new Response(null, { status: 200 });

        if (path === "/api/v1/machines") {
            return {
                response,
                data: { items: [{ id: "machine-1", name: "First", state: "up" }] },
            };
        }

        if (path === "/api/v1/volumes") return { response, data: { items: [] } };

        return {
            response,
            data: { status: "healthy", machines: [], links: [], issues: [] },
        };
    },
};

// SAFETY: initialization only issues the GET requests answered above.
vi.spyOn(uncloud, "ucClient").mockReturnValue(
    sidecar as typeof sidecar & ReturnType<typeof uncloud.ucClient>,
);

describe("cluster initialization API (PostgreSQL)", () => {
    const databaseName = `clowder_initialization_test_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;
    let organizationId: string;

    const config = {
        machine: "First",
        greptimeStorage: { type: "volume" as const, source: "clowder-monitoring-greptime" },
        alloyStorage: { type: "volume" as const, source: "clowder-monitoring-alloy" },
        retentionDays: 14,
    };

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });
        organizationId = await insertUserWithOrganization(
            db,
            "initializer",
            "Initializer",
            "initialize@example.test",
        );
        // SAFETY: router authorization reads only the identity and active organization.
        context = {
            db,
            session: {
                user: { id: "initializer" },
                session: { activeOrganizationId: organizationId },
            },
        } as Context;
    }, 30_000);

    afterAll(async () => {
        await db?.$client.end();

        if (admin) {
            await admin.$client.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
            await admin.$client.end();
        }
    });

    it("refuses cluster URLs with credentials or loopback, link-local and metadata hosts", async () => {
        for (const sidecarUrl of [
            "http://127.0.0.1:9",
            "http://localhost:51443",
            "http://[::1]:51443",
            "http://169.254.169.254",
            "http://metadata.google.internal",
            "http://user:secret@sidecar.test",
            "http://sidecar.test/api",
        ]) {
            await expect(
                call(
                    clusterRouter.createCluster,
                    { name: "Blocked", sidecarUrl, sidecarToken: "t" },
                    { context },
                ),
                sidecarUrl,
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        }

        for (const server of ["https://127.0.0.1:6443", "https://user:secret@k8s.test"]) {
            await expect(
                call(
                    clusterRouter.createKubernetesCluster,
                    { name: "Blocked", server, token: "t" },
                    { context },
                ),
                server,
            ).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: expect.not.stringContaining("connect"),
            });
        }

        // Private networks stay allowed: sidecars often sit on the LAN or the Uncloud overlay.
        await expect(
            call(
                clusterRouter.createCluster,
                { name: "Private", sidecarUrl: "https://10.210.0.2:51443", sidecarToken: "t" },
                { context },
            ),
        ).resolves.toMatchObject({ name: "Private" });
    });

    it("requires explicit initialization, persists choices atomically, and retries without changing them", async () => {
        const added = await call(
            clusterRouter.createCluster,
            {
                name: "Test",
                sidecarUrl: "http://sidecar.test",
                sidecarToken: "never-return-this",
            },
            { context },
        );

        const clusterId = added.id!;
        const [before] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(before).toMatchObject({
            initializationStatus: "uninitialized",
            initializationRequestedAt: null,
        });
        await call(
            clusterRouter.initializeCluster,
            { clusterId, configuration: config },
            { context },
        );
        const [queued] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(queued).toMatchObject({
            initializationStatus: "queued",
            initializationConfiguration: { ...config, storedMetrics: "charted" },
        });
        expect(queued?.initializationRequestedAt).toBeInstanceOf(Date);
        await expect(
            call(
                clusterRouter.initializeCluster,
                { clusterId, configuration: config },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
            call(clusterRouter.deleteCluster, { clusterId }, { context }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await db
            .update(clusters)
            .set({ initializationStatus: "failed" })
            .where(eq(clusters.id, clusterId));
        await call(clusterRouter.retryInitialization, { clusterId }, { context });
        const [retried] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(retried?.initializationConfiguration).toEqual({
            ...config,
            storedMetrics: "charted",
        });
        const result = await call(clusterRouter.getCluster, { clusterId }, { context });
        expect(result.canInitialize).toBe(true);
        expect(result).not.toHaveProperty("sidecarToken");
    });

    it("re-runs failed initialization with a replacement configuration", async () => {
        const added = await call(
            clusterRouter.createCluster,
            { name: "Reconfigure", sidecarUrl: "http://sidecar.test", sidecarToken: "secret" },
            { context },
        );

        const clusterId = added.id!;
        await call(
            clusterRouter.initializeCluster,
            { clusterId, configuration: config },
            { context },
        );
        const projectId = randomUUID();
        const resourceId = randomUUID();
        await db
            .insert(projects)
            .values({ id: projectId, clusterId, name: "Reconfigure-internal", isInternal: true });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "Monitoring",
            type: "compose",
            settings: config,
        });
        await db.insert(clusterMonitoring).values({
            clusterId,
            projectId,
            resourceId,
            encryptedPassword: "test-ciphertext",
        });
        await db
            .update(clusters)
            .set({ initializationStatus: "failed" })
            .where(eq(clusters.id, clusterId));

        const replacement = {
            ...config,
            retentionDays: 30,
            alloyStorage: { type: "volume" as const, source: "replacement-alloy" },
        };

        const retried = await call(
            clusterRouter.retryInitialization,
            { clusterId, configuration: replacement },
            { context },
        );

        expect(retried).toMatchObject({ id: clusterId, initializationStatus: "queued" });
        const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(cluster).toMatchObject({
            initializationStatus: "queued",
            initializationConfiguration: replacement,
        });
        const [resource] = await db.select().from(resources).where(eq(resources.id, resourceId));
        expect(resource?.settings).toEqual(replacement);
        const history = await call(clusterRouter.listDeployments, { clusterId }, { context });
        expect(history[0]).toMatchObject({
            name: "InitializeCluster",
            status: "queued",
            configuration: replacement,
        });

        // Unknown machines are rejected before anything is queued.
        await expect(
            call(
                clusterRouter.retryInitialization,
                { clusterId, configuration: { ...replacement, machine: "gone" } },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        const [unchanged] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(unchanged?.initializationConfiguration).toEqual(replacement);
    });

    it("re-runs ready initialization and rejects anything still in flight", async () => {
        const added = await call(
            clusterRouter.createCluster,
            { name: "Rerun", sidecarUrl: "http://sidecar.test", sidecarToken: "secret" },
            { context },
        );

        const clusterId = added.id!;
        await call(
            clusterRouter.initializeCluster,
            { clusterId, configuration: config },
            { context },
        );
        await db
            .update(clusters)
            .set({
                initializationStatus: "ready",
                initializedAt: new Date(),
                greptimeUrl: "http://clowder-monitoring-greptimedb.internal:4006",
            })
            .where(eq(clusters.id, clusterId));

        await call(clusterRouter.retryInitialization, { clusterId }, { context });
        const [rerun] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(rerun).toMatchObject({
            initializationStatus: "queued",
            initializationConfiguration: config,
            initializedAt: null,
        });
        expect(rerun?.initializationRequestedAt).toBeInstanceOf(Date);

        for (const status of ["uninitialized", "queued", "running", "retrying"] as const) {
            await db
                .update(clusters)
                .set({ initializationStatus: status })
                .where(eq(clusters.id, clusterId));
            await expect(
                call(clusterRouter.retryInitialization, { clusterId }, { context }),
            ).rejects.toMatchObject({ code: "CONFLICT" });
        }

        // A re-run without a replacement still needs a saved configuration.
        await db
            .update(clusters)
            .set({ initializationStatus: "failed", initializationConfiguration: null })
            .where(eq(clusters.id, clusterId));
        await expect(
            call(clusterRouter.retryInitialization, { clusterId }, { context }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("hides internal projects, resources, and project counts, including direct-ID access", async () => {
        const clusterId = randomUUID();
        const projectId = randomUUID();
        await db.insert(clusters).values({
            id: clusterId,
            name: "Private",
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "secret",
            organizationId,
        });
        await db
            .insert(projects)
            .values({ id: projectId, clusterId, name: "Monitoring", isInternal: true });
        await db.insert(resources).values({
            id: randomUUID(),
            projectId,
            environmentId: projectId,
            name: "Private spec",
            spec: "private",
        });
        expect(await call(projectsRouter.listProjects, undefined, { context })).toEqual([]);
        expect(
            (await call(clusterRouter.getCluster, { clusterId }, { context })).projectCount,
        ).toBe(0);
        // Internal projects can be read by ID but never have resources created in them.
        await expect(
            call(resourcesRouter.createResource, { projectId, name: "Injected" }, { context }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("records an InitializeCluster deployment with logs for every request", async () => {
        const added = await call(
            clusterRouter.createCluster,
            { name: "Deployments", sidecarUrl: "http://sidecar.test", sidecarToken: "secret" },
            { context },
        );

        const clusterId = added.id!;

        const first = await call(
            clusterRouter.initializeCluster,
            { clusterId, configuration: config },
            { context },
        );

        expect(first.deploymentId).toBeDefined();
        const listed = await call(clusterRouter.listDeployments, { clusterId }, { context });
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({
            name: "InitializeCluster",
            status: "queued",
            clusterId,
        });

        const detail = await call(
            clusterRouter.getDeployment,
            { deploymentId: first.deploymentId! },
            { context },
        );

        expect(detail.logs).toEqual([]);
        expect(detail.configuration).toEqual({ ...config, storedMetrics: "charted" });
        await db
            .update(clusters)
            .set({ initializationStatus: "failed" })
            .where(eq(clusters.id, clusterId));

        const second = await call(clusterRouter.retryInitialization, { clusterId }, { context });

        expect(second.deploymentId).toBeDefined();
        expect(second.deploymentId).not.toBe(first.deploymentId);
        expect(await call(clusterRouter.listDeployments, { clusterId }, { context })).toHaveLength(
            2,
        );
        await expect(
            call(clusterRouter.getDeployment, { deploymentId: randomUUID() }, { context }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        // Deployments in other organizations stay invisible, even by id.
        const foreignOrg = randomUUID();
        await db.$client.query(
            `INSERT INTO organization (id, name, slug, created_at) VALUES ($1, 'Foreign', $2, now())`,
            [foreignOrg, `foreign-${foreignOrg.slice(0, 8)}`],
        );
        const foreignCluster = randomUUID();
        const foreignDeployment = randomUUID();
        await db.insert(clusters).values({
            id: foreignCluster,
            name: "Foreign",
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "secret",
            organizationId: foreignOrg,
        });
        await db.insert(deployments).values({
            id: foreignDeployment,
            clusterId: foreignCluster,
            name: "InitializeCluster",
            jobId: `foreign:${randomUUID()}`,
        });
        await expect(
            call(clusterRouter.getDeployment, { deploymentId: foreignDeployment }, { context }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
            call(clusterRouter.listDeployments, { clusterId: foreignCluster }, { context }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        const all = await call(clusterRouter.listAllDeployments, {}, { context });
        expect(all.items.some((d) => d.id === first.deploymentId)).toBe(true);
        expect(all.items.some((d) => d.id === second.deploymentId)).toBe(true);
        expect(all.items.some((d) => d.id === foreignDeployment)).toBe(false);
        expect(all.items.find((d) => d.id === first.deploymentId)?.clusterName).toBe("Deployments");

        const readyOnly = await call(
            clusterRouter.listAllDeployments,
            { status: "ready" },
            { context },
        );

        expect(readyOnly.items).toEqual([]);
        expect(readyOnly.total).toBe(0);

        const cancelled = await call(
            clusterRouter.cancelDeployment,
            { deploymentId: second.deploymentId! },
            { context },
        );

        expect(cancelled).toMatchObject({ id: second.deploymentId, status: "cancelled" });

        const afterCancel = await call(
            clusterRouter.getDeployment,
            { deploymentId: second.deploymentId! },
            { context },
        );

        expect(afterCancel.status).toBe("cancelled");
        await expect(
            call(
                clusterRouter.cancelDeployment,
                { deploymentId: second.deploymentId! },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
            call(clusterRouter.cancelDeployment, { deploymentId: randomUUID() }, { context }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        const [failedCluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));

        expect(failedCluster?.initializationStatus).toBe("failed");
    });

    it("exposes monitoring connection details, gating the password to admins", async () => {
        const added = await call(
            clusterRouter.createCluster,
            { name: "Monitoring", sidecarUrl: "http://sidecar.test", sidecarToken: "secret" },
            { context },
        );

        const clusterId = added.id!;
        expect(
            await call(clusterRouter.getMonitoringConnection, { clusterId }, { context }),
        ).toEqual({ configured: false });
        await call(
            clusterRouter.initializeCluster,
            { clusterId, configuration: config },
            { context },
        );
        const projectId = randomUUID();
        const resourceId = randomUUID();
        await db
            .insert(projects)
            .values({ id: projectId, clusterId, name: "Monitoring", isInternal: true });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "Monitoring",
            type: "compose",
            spec: "template",
        });
        const secret = "test-app-secret-with-at-least-32-chars";
        await db.insert(clusterMonitoring).values({
            clusterId,
            projectId,
            resourceId,
            encryptedPassword: encryptMonitoringPassword("greptime-pw", secret, clusterId),
        });
        const previous = process.env.APP_SECRET;
        process.env.APP_SECRET = secret;

        try {
            const conn = await call(
                clusterRouter.getMonitoringConnection,
                { clusterId },
                { context },
            );

            expect(conn).toMatchObject({
                configured: true,
                database: "monitoring",
                username: "clowder",
                ingestUrl: "http://clowder-monitoring-greptimedb.internal:4006",
                httpUrl: "http://clowder-monitoring-greptimedb.internal:4000",
                password: "greptime-pw",
            });
        } finally {
            if (previous === undefined) delete process.env.APP_SECRET;
            else process.env.APP_SECRET = previous;
        }

        process.env.APP_SECRET = `${secret}-rotated`;

        try {
            const rotated = await call(
                clusterRouter.getMonitoringConnection,
                { clusterId },
                { context },
            );

            expect(rotated).toMatchObject({
                configured: true,
                password: null,
            });
        } finally {
            if (previous === undefined) delete process.env.APP_SECRET;
            else process.env.APP_SECRET = previous;
        }

        await expect(
            call(clusterRouter.getMonitoringConnection, { clusterId: randomUUID() }, { context }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it.each(["initialize", "retry"] as const)(
        "rolls back the %s request if deployment history cannot be persisted",
        async (action) => {
            const clusterId = randomUUID();
            const requestedAt = new Date("2026-01-01T00:00:00Z");
            await db.insert(clusters).values({
                id: clusterId,
                organizationId,
                name: "Atomic request",
                sidecarUrl: "http://sidecar.test",
                sidecarToken: "secret",
                initializationStatus: action === "retry" ? "failed" : "uninitialized",
                initializationConfiguration: action === "retry" ? config : null,
                initializationRequestedAt: action === "retry" ? requestedAt : null,
                initializationError: action === "retry" ? "Previous failure" : null,
            });
            const before = await db.select().from(clusters).where(eq(clusters.id, clusterId));
            // The UUID is generated here, never supplied by a request.
            await db.$client.query(
                `ALTER TABLE deployments ADD CONSTRAINT reject_test_deployment CHECK (cluster_id <> '${clusterId}') NOT VALID`,
            );

            try {
                await expect(
                    action === "initialize"
                        ? call(
                              clusterRouter.initializeCluster,
                              { clusterId, configuration: config },
                              { context },
                          )
                        : call(clusterRouter.retryInitialization, { clusterId }, { context }),
                ).rejects.toThrow();
                expect(await db.select().from(clusters).where(eq(clusters.id, clusterId))).toEqual(
                    before,
                );
                expect(
                    await db.select().from(deployments).where(eq(deployments.clusterId, clusterId)),
                ).toEqual([]);
            } finally {
                await db.$client.query(
                    "ALTER TABLE deployments DROP CONSTRAINT reject_test_deployment",
                );
            }
        },
    );

    it.each(["initialize", "retry"] as const)(
        "accepts exactly one concurrent %s request and records its matching deployment",
        async (action) => {
            const clusterId = randomUUID();
            await db.insert(clusters).values({
                id: clusterId,
                organizationId,
                name: "Concurrent request",
                sidecarUrl: "http://sidecar.test",
                sidecarToken: "secret",
                initializationStatus: action === "retry" ? "failed" : "uninitialized",
                initializationConfiguration: action === "retry" ? config : null,
            });

            const request = () =>
                action === "initialize"
                    ? call(
                          clusterRouter.initializeCluster,
                          { clusterId, configuration: config },
                          { context },
                      )
                    : call(clusterRouter.retryInitialization, { clusterId }, { context });

            const results = await Promise.allSettled([request(), request()]);
            expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
            expect(results.find((result) => result.status === "rejected")).toMatchObject({
                reason: { code: "CONFLICT" },
            });
            const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));

            const history = await db
                .select()
                .from(deployments)
                .where(eq(deployments.clusterId, clusterId));

            expect(history).toHaveLength(1);
            expect(history[0]).toMatchObject({
                status: "queued",
                configuration: config,
                jobId: `${clusterId}:${cluster!.initializationRequestedAt!.toISOString()}`,
            });
            expect(cluster).toMatchObject({
                initializationStatus: "queued",
                initializationConfiguration: config,
            });
        },
    );

    it.each([
        "/var/lib//docker",
        "/var/lib//containerd/data",
        "/var/lib/docker//volumes",
        "/srv//data",
        "/srv/data/",
        "/srv/./data",
        "/srv/data/../other",
        "/srv/",
    ])("rejects noncanonical or protected storage %s without queuing work", async (source) => {
        const clusterId = randomUUID();
        await db.insert(clusters).values({
            id: clusterId,
            organizationId,
            name: "Storage validation",
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "secret",
        });
        await expect(
            call(
                clusterRouter.initializeCluster,
                {
                    clusterId,
                    configuration: { ...config, greptimeStorage: { type: "bind", source } },
                },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(cluster).toMatchObject({
            initializationStatus: "uninitialized",
            initializationRequestedAt: null,
        });
        expect(
            await db.select().from(deployments).where(eq(deployments.clusterId, clusterId)),
        ).toEqual([]);
    });

    it("reveals the monitoring password to every member of the organization", async () => {
        const role = "member";
        const clusterId = randomUUID();
        const projectId = randomUUID();
        const resourceId = randomUUID();
        const userId = randomUUID();
        const secret = "test-monitoring-role-secret-at-least-32-characters";
        await db.$client.query(
            `INSERT INTO "user" (id, name, email) VALUES ($1, 'Role test', $2)`,
            [userId, `${userId}@test.example`],
        );
        await db.$client.query(
            `INSERT INTO member (id, user_id, organization_id, role, created_at) VALUES ($1, $2, $3, $4, now())`,
            [randomUUID(), userId, organizationId, role],
        );
        await db.insert(clusters).values({
            id: clusterId,
            organizationId,
            name: "Secret roles",
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "private-sidecar-token",
        });
        await db
            .insert(projects)
            .values({ id: projectId, clusterId, name: "Monitoring", isInternal: true });
        await db
            .insert(resources)
            .values({ id: resourceId, projectId, environmentId: projectId, name: "Monitoring" });
        await db.insert(clusterMonitoring).values({
            clusterId,
            projectId,
            resourceId,
            encryptedPassword: encryptMonitoringPassword(
                "private-monitoring-password",
                secret,
                clusterId,
            ),
        });

        // SAFETY: authorization reads the test user's identity and selected organization only.
        const roleContext = {
            db,
            session: {
                user: { id: userId },
                session: { activeOrganizationId: organizationId },
            },
        } as Context;

        vi.stubEnv("APP_SECRET", secret);

        try {
            const connection = await call(
                clusterRouter.getMonitoringConnection,
                { clusterId },
                { context: roleContext },
            );

            expect(connection).toMatchObject({
                configured: true,
                password: "private-monitoring-password",
            });
            expect(connection).not.toHaveProperty("encryptedPassword");
            expect(connection).not.toHaveProperty("sidecarToken");
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("rejects dangerous storage paths and missing machines", async () => {
        const added = await call(
            clusterRouter.createCluster,
            { name: "Validation", sidecarUrl: "http://sidecar.test", sidecarToken: "secret" },
            { context },
        );

        for (const source of [
            "/",
            "/etc",
            "/var/lib/docker",
            "/srv/../etc",
            "/srv/data${SECRET}",
        ]) {
            await expect(
                call(
                    clusterRouter.initializeCluster,
                    {
                        clusterId: added.id!,
                        configuration: { ...config, greptimeStorage: { type: "bind", source } },
                    },
                    { context },
                ),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        }

        await expect(
            call(
                clusterRouter.initializeCluster,
                {
                    clusterId: added.id!,
                    configuration: { ...config, machine: "other-cluster-machine" },
                },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("updates retention without redeploying, validating input", async () => {
        const added = await call(
            clusterRouter.createCluster,
            { name: "Retention", sidecarUrl: "http://sidecar.test", sidecarToken: "secret" },
            { context },
        );

        const clusterId = added.id!;

        for (const retentionDays of [0, 366, 1.5]) {
            await expect(
                call(clusterRouter.updateRetention, { clusterId, retentionDays }, { context }),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        }

        await expect(
            call(
                clusterRouter.updateRetention,
                { clusterId: randomUUID(), retentionDays: 30 },
                { context },
            ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        // No monitoring row yet: nothing to apply retention to.
        await expect(
            call(clusterRouter.updateRetention, { clusterId, retentionDays: 30 }, { context }),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        const projectId = randomUUID();
        const resourceId = randomUUID();
        const configuration = { machine: "First", retentionDays: 14 };
        await db
            .insert(projects)
            .values({ id: projectId, clusterId, name: "Retention-internal", isInternal: true });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "Monitoring",
            type: "compose",
            settings: configuration,
        });
        await db.insert(clusterMonitoring).values({
            clusterId,
            projectId,
            resourceId,
            encryptedPassword: "test-ciphertext",
        });
        await db
            .update(clusters)
            .set({ initializationConfiguration: configuration })
            .where(eq(clusters.id, clusterId));

        // Same value is a no-op that never touches the sidecar.
        await expect(
            call(clusterRouter.updateRetention, { clusterId, retentionDays: 14 }, { context }),
        ).resolves.toEqual({ retentionDays: 14 });

        const [untouched] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(untouched?.initializationConfiguration).toEqual(configuration);
    });

    it("changes the scrape interval by rolling monitoring out again, keeping it monitored", async () => {
        const added = await call(
            clusterRouter.createCluster,
            { name: "Interval", sidecarUrl: "http://sidecar.test", sidecarToken: "secret" },
            { context },
        );

        const clusterId = added.id!;

        await expect(
            call(
                clusterRouter.updateScrapeInterval,
                // @ts-expect-error: only the offered intervals are accepted.
                { clusterId, scrapeIntervalSeconds: 20 },
                { context },
            ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        // No monitoring yet: nothing to redeploy.
        await expect(
            call(
                clusterRouter.updateScrapeInterval,
                { clusterId, scrapeIntervalSeconds: 15 },
                { context },
            ),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        const projectId = randomUUID();
        const resourceId = randomUUID();
        const configuration = { machine: "First", retentionDays: 14 };
        await db
            .insert(projects)
            .values({ id: projectId, clusterId, name: "Interval-internal", isInternal: true });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "Monitoring",
            type: "compose",
            settings: configuration,
        });
        await db.insert(clusterMonitoring).values({
            clusterId,
            projectId,
            resourceId,
            encryptedPassword: "test-ciphertext",
            templateVersion: MONITORING_VERSION,
        });
        await db
            .update(clusters)
            .set({ initializationConfiguration: configuration, initializedAt: new Date() })
            .where(eq(clusters.id, clusterId));

        await expect(
            call(
                clusterRouter.updateScrapeInterval,
                { clusterId, scrapeIntervalSeconds: 15 },
                { context },
            ),
        ).resolves.toEqual({ scrapeIntervalSeconds: 15 });

        const [cluster] = await db.select().from(clusters).where(eq(clusters.id, clusterId));
        expect(cluster?.initializationConfiguration).toEqual({
            ...configuration,
            scrapeIntervalSeconds: 15,
        });
        // Still monitored while the worker redeploys, unlike re-running initialization.
        expect(cluster?.initializedAt).not.toBeNull();

        const [resource] = await db.select().from(resources).where(eq(resources.id, resourceId));
        expect(resource?.settings).toEqual({ ...configuration, scrapeIntervalSeconds: 15 });

        const [monitoring] = await db
            .select()
            .from(clusterMonitoring)
            .where(eq(clusterMonitoring.clusterId, clusterId));

        expect(monitoring?.templateVersion).toBe(MONITORING_VERSION - 1);

        await call(
            clusterRouter.updateStoredMetrics,
            { clusterId, storedMetrics: "charted" },
            { context },
        );

        const [chosen] = await db.select().from(clusters).where(eq(clusters.id, clusterId));

        expect(chosen?.initializationConfiguration).toEqual({
            ...configuration,
            scrapeIntervalSeconds: 15,
            storedMetrics: "charted",
        });
        expect(await listOutdatedMonitoring(db, MONITORING_VERSION)).toContainEqual({ clusterId });
    });

    it("deploys an edited monitoring Compose file until it's reset", async () => {
        const clusterId = randomUUID();
        const projectId = randomUUID();
        const resourceId = randomUUID();

        await db.insert(clusters).values({
            id: clusterId,
            name: "Edited",
            organizationId,
            sidecarUrl: "http://sidecar.test",
            sidecarToken: "token",
            initializationStatus: "ready",
            initializedAt: new Date(),
            initializationRequestedAt: new Date(),
            initializationConfiguration: config,
        });
        await db
            .insert(projects)
            .values({ id: projectId, clusterId, name: "Edited-internal", isInternal: true });
        await db.insert(resources).values({
            id: resourceId,
            projectId,
            environmentId: projectId,
            name: "Monitoring",
            type: "compose",
            spec: MONITORING_TEMPLATE,
            draftSpec: MONITORING_TEMPLATE,
        });
        await db.insert(clusterMonitoring).values({
            clusterId,
            projectId,
            resourceId,
            encryptedPassword: "test-ciphertext",
            templateVersion: MONITORING_VERSION,
        });

        const save = (spec: string | null, expectedSpec: string | null) =>
            call(
                clusterRouter.updateMonitoringSpec,
                { clusterId, spec, expectedSpec },
                { context },
            );

        const state = async () => {
            const [row] = await db
                .select({
                    custom: clusterMonitoring.customTemplate,
                    draft: resources.draftSpec,
                    status: clusters.initializationStatus,
                })
                .from(clusterMonitoring)
                .innerJoin(resources, eq(resources.id, clusterMonitoring.resourceId))
                .innerJoin(clusters, eq(clusters.id, clusterMonitoring.clusterId))
                .where(eq(clusterMonitoring.clusterId, clusterId));

            return row;
        };

        const edited = MONITORING_TEMPLATE.replace('GOGC: "25"', 'GOGC: "50"');
        expect(edited).not.toBe(MONITORING_TEMPLATE);

        // The file has root access to every machine, which clusters:write alone doesn't give.
        await expect(
            call(
                clusterRouter.updateMonitoringSpec,
                { clusterId, spec: edited, expectedSpec: MONITORING_TEMPLATE },
                {
                    context: {
                        db,
                        session: null,
                        apiKey: {
                            id: "key",
                            name: "Clusters",
                            organizationId,
                            permissions: { clusters: ["read", "write"] },
                        },
                    },
                },
            ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // A refused edit leaves the running stack alone.
        await expect(save("services: {}", MONITORING_TEMPLATE)).rejects.toThrow(
            "needs the services",
        );
        await expect(
            save(edited.replace("services:\n", "services:\n    extra: {}\n"), MONITORING_TEMPLATE),
        ).rejects.toThrow("no others");
        await expect(
            save(
                `x-ports: &ports\n    ports: ["4000:4000"]\n${edited.replace("clowder-monitoring-alloy:\n", "clowder-monitoring-alloy:\n        <<: *ports\n")}`,
                MONITORING_TEMPLATE,
            ),
        ).rejects.toThrow("must not publish");
        await expect(save(edited, "stale")).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(save(null, "stale")).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await state()).toEqual({
            custom: null,
            draft: MONITORING_TEMPLATE,
            status: "ready",
        });

        const { deploymentId } = await save(edited, MONITORING_TEMPLATE);
        expect(await state()).toEqual({ custom: edited, draft: edited, status: "queued" });
        expect((await getDeploymentWithLogs(db, deploymentId))?.name).toBe("InitializeCluster");
        // What the worker reads the file from.
        expect(await prepareMonitoring(db, clusterId, "unused", MONITORING_TEMPLATE)).toMatchObject(
            { customTemplate: edited },
        );

        // One at a time: the first is still deploying.
        await expect(save(null, edited)).rejects.toMatchObject({ code: "CONFLICT" });

        // A file that fails to deploy can be reset.
        await setInitializationStatus(db, clusterId, "failed", "broken");
        await save(null, edited);
        expect(await state()).toEqual({
            custom: null,
            draft: MONITORING_TEMPLATE,
            status: "queued",
        });
    });

    it("rejects sidecar URLs that are not http(s) URLs", async () => {
        for (const sidecarUrl of ["sidecar.test", "ftp://sidecar.test", "not a url"]) {
            await expect(
                call(
                    clusterRouter.createCluster,
                    { name: "Bad", sidecarUrl, sidecarToken: "token" },
                    { context },
                ),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        }
    });

    it("never moves a cluster on once its setup was cancelled", async () => {
        const id = randomUUID();
        const jobId = randomUUID();

        await db.insert(clusters).values({
            id,
            name: "Cancelled",
            organizationId: context.session!.session.activeOrganizationId!,
            initializationStatus: "queued",
        });
        await db
            .insert(deployments)
            .values({ id: randomUUID(), clusterId: id, name: "InitializeCluster", jobId });

        const status = async () =>
            (await db.select().from(clusters).where(eq(clusters.id, id)))[0]?.initializationStatus;

        await setInitializationStatus(db, id, "running", null, jobId);
        expect(await status()).toBe("running");

        await db
            .update(clusters)
            .set({ initializationStatus: "failed" })
            .where(eq(clusters.id, id));
        await db
            .update(deployments)
            .set({ status: "cancelled" })
            .where(eq(deployments.jobId, jobId));
        await setInitializationStatus(db, id, "running", null, jobId);
        expect(await status()).toBe("failed");
    });

    it("keeps a custom GreptimeDB URL when initialization becomes ready", async () => {
        const created = await call(
            clusterRouter.createCluster,
            {
                name: "Custom",
                sidecarUrl: "http://sidecar.test",
                sidecarToken: "token",
            },
            { context },
        );

        // Clusters added while the API still took one keep it.
        await db
            .update(clusters)
            .set({ greptimeUrl: "http://greptime.custom:4006" })
            .where(eq(clusters.id, created.id!));

        const plain = await call(
            clusterRouter.createCluster,
            { name: "Plain", sidecarUrl: "http://sidecar.test", sidecarToken: "token" },
            { context },
        );

        await setInitializationStatus(db, created.id!, "ready", null);
        await setInitializationStatus(db, plain.id!, "ready", null);
        const [custom] = await db.select().from(clusters).where(eq(clusters.id, created.id!));
        const [fallback] = await db.select().from(clusters).where(eq(clusters.id, plain.id!));
        expect(custom?.greptimeUrl).toBe("http://greptime.custom:4006");
        expect(fallback?.greptimeUrl).toBe("http://clowder-monitoring-greptimedb.internal:4006");
    });

    it("names the machines whose sidecar lacks the GeoIP database", async () => {
        const created = await call(
            clusterRouter.createCluster,
            { name: "Geoip", sidecarUrl: "http://sidecar.test", sidecarToken: "token" },
            { context },
        );

        await call(
            clusterRouter.initializeCluster,
            { clusterId: created.id!, configuration: config },
            { context },
        );
        const response = new Response(null, { status: 200 });

        const outdated = {
            GET: async (path: string) => ({
                response,
                data:
                    path === "/api/v1/machines"
                        ? { items: [{ id: "machine-1", name: "First", state: "up" }] }
                        : { items: [] },
            }),
            POST: async () => ({ response, data: { exitCode: 1 } }),
        };

        // SAFETY: the handler only issues the GET and POST requests answered above.
        vi.spyOn(uncloud, "ucClient").mockReturnValueOnce(
            outdated as typeof outdated & ReturnType<typeof uncloud.ucClient>,
        );
        vi.spyOn(console, "error").mockImplementation(() => {});

        const [deployment] = await db
            .select({ id: deployments.id })
            .from(deployments)
            .where(eq(deployments.clusterId, created.id!));

        const handler = createInitializeClusterHandler(db, "x".repeat(32), {
            deploymentId: deployment!.id,
        });

        await expect(handler(created.id!, new AbortController().signal)).rejects.toThrow();
        const detail = await getDeploymentWithLogs(db, deployment!.id);
        expect(detail?.logs.some((entry) => entry.text.includes("sidecar on First:"))).toBe(true);
    });

    it("removes this cluster's monitoring from before the rename, and nobody else's", async () => {
        const created = await call(
            clusterRouter.createCluster,
            { name: "Legacy", sidecarUrl: "http://sidecar.test", sidecarToken: "token" },
            { context },
        );

        await call(
            clusterRouter.initializeCluster,
            { clusterId: created.id!, configuration: config },
            { context },
        );
        const response = new Response(null, { status: 200 });
        const removed: string[] = [];

        const owners = new Map([
            ["legacy-greptime", created.id!],
            ["legacy-alloy", "another-cluster"],
        ]);

        const legacy = {
            GET: async (path: string, options?: { params?: { path?: { id?: string } } }) => {
                const id = options?.params?.path?.id ?? "";

                if (path === "/api/v1/machines")
                    return {
                        response,
                        data: { items: [{ id: "machine-1", name: "First", state: "up" }] },
                    };

                if (path === "/api/v1/services")
                    return {
                        response,
                        data: {
                            items: [
                                { id: "legacy-greptime", name: "stoat-monitoring-greptimedb" },
                                { id: "legacy-alloy", name: "stoat-monitoring-alloy" },
                            ],
                        },
                    };

                return {
                    response,
                    data: {
                        containers: [
                            {
                                container: {
                                    Config: {
                                        Env: [`STOAT_MONITORING_CLUSTER_ID=${owners.get(id)}`],
                                    },
                                },
                            },
                        ],
                    },
                };
            },
            // The GeoIP check passes; the deploy that follows fails, ending the attempt there.
            POST: async (path: string) => {
                if (path === "/api/v1/machines/{id}/exec")
                    return { response, data: { exitCode: 0 } };
                throw new Error("deploy is out of scope");
            },
            DELETE: async (_path: string, options: { params: { path: { id: string } } }) => {
                removed.push(options.params.path.id);

                return { response, data: { status: "ok" } };
            },
        };

        // SAFETY: the handler only issues the GET, POST and DELETE requests answered above.
        vi.spyOn(uncloud, "ucClient").mockReturnValueOnce(
            legacy as typeof legacy & ReturnType<typeof uncloud.ucClient>,
        );
        vi.spyOn(console, "error").mockImplementation(() => {});

        const handler = createInitializeClusterHandler(db, "x".repeat(32));

        await expect(handler(created.id!, new AbortController().signal)).rejects.toThrow();
        expect(removed).toEqual(["legacy-greptime"]);
    });
});
