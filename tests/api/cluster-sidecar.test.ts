import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { clusters } from "@clowder/db/schema/index";
import * as uncloud from "@clowder/uncloud";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { clusterRouter } from "../../packages/api/src/routers/cluster";
import { insertUserWithOrganization } from "../users";

const healthyDiagnostics = {
    status: "healthy",
    machines: [],
    links: [],
    issues: [],
    versionDrift: false,
};

function networkError(code: string, message: string) {
    const cause = Object.assign(new Error(message), { code });

    return new TypeError("fetch failed", { cause });
}

describe("cluster sidecar verification and updates (PostgreSQL)", () => {
    const databaseName = `clowder_sidecar_test_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;
    let organizationId: string;

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });
        organizationId = await insertUserWithOrganization(
            db,
            "sidecar-tester",
            "Sidecar Tester",
            "sidecar@example.test",
        );
        // SAFETY: router authorization reads only the identity and active organization.
        context = {
            db,
            session: {
                user: { id: "sidecar-tester" },
                session: { activeOrganizationId: organizationId },
            },
        } as Context;
    }, 30_000);

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    afterAll(async () => {
        await db?.$client.end();

        if (admin) {
            await admin.$client.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
            await admin.$client.end();
        }
    });

    it("refuses to create a cluster when the sidecar cannot be reached and does not save it", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw networkError("ENOTFOUND", "getaddrinfo ENOTFOUND sidebar.internal");
            }),
        );

        await expect(
            call(
                clusterRouter.createCluster,
                {
                    name: "Typo",
                    sidecarUrl: "http://sidebar.internal",
                    sidecarToken: "secret-token",
                },
                { context },
            ),
        ).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Can't reach the sidecar at sidebar.internal: the name doesn't resolve.",
        });

        const saved = await db.select().from(clusters).where(eq(clusters.name, "Typo"));
        expect(saved).toHaveLength(0);
    });

    it("refuses to create a cluster when the sidecar rejects the token", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(
                async () =>
                    new Response(JSON.stringify({ error: "unauthorized" }), {
                        status: 401,
                        headers: { "content-type": "application/json" },
                    }),
            ),
        );

        await expect(
            call(
                clusterRouter.createCluster,
                {
                    name: "WrongToken",
                    sidecarUrl: "http://sidecar.internal",
                    sidecarToken: "bad-token",
                },
                { context },
            ),
        ).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: expect.stringContaining("rejected the token"),
        });

        const saved = await db.select().from(clusters).where(eq(clusters.name, "WrongToken"));
        expect(saved).toHaveLength(0);
    });

    it("refuses to create a cluster when the URL does not answer like a sidecar", async () => {
        for (const payload of [{ ok: true }, { status: "ok" }, { status: "healthy" }]) {
            vi.stubGlobal(
                "fetch",
                vi.fn(
                    async () =>
                        new Response(JSON.stringify(payload), {
                            status: 200,
                            headers: { "content-type": "application/json" },
                        }),
                ),
            );

            await expect(
                call(
                    clusterRouter.createCluster,
                    {
                        name: "NotSidecar",
                        sidecarUrl: "http://other.internal",
                        sidecarToken: "token",
                    },
                    { context },
                ),
                JSON.stringify(payload),
            ).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: "That URL didn't answer like a Clowder sidecar.",
            });
        }
    });

    it("creates a cluster once the sidecar answers diagnostics and returns sidecarUrl in getCluster", async () => {
        const requests: { url: string; auth: string | null }[] = [];

        vi.stubGlobal(
            "fetch",
            vi.fn(async (request: Request) => {
                requests.push({
                    url: request.url,
                    auth: request.headers.get("authorization"),
                });

                return new Response(JSON.stringify(healthyDiagnostics), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }),
        );

        const created = await call(
            clusterRouter.createCluster,
            {
                name: "Reachable",
                sidecarUrl: "http://sidecar.internal",
                sidecarToken: "good-token",
            },
            { context },
        );

        expect(requests).toEqual([
            {
                url: "http://sidecar.internal/api/v1/cluster/diagnostics",
                auth: "Bearer good-token",
            },
        ]);

        const fetched = await call(
            clusterRouter.getCluster,
            { clusterId: created.id! },
            { context },
        );

        expect(fetched.sidecarUrl).toBe("http://sidecar.internal");
        expect(fetched.diagnosticsError).toBeNull();
        expect(fetched).not.toHaveProperty("sidecarToken");
    });

    it("needs the token again for a new URL, and rejects unreachable updates", async () => {
        const id = randomUUID();

        await db.insert(clusters).values({
            id,
            name: "BrokenUrl",
            organizationId,
            sidecarUrl: "http://sidebar.internal",
            sidecarToken: "saved-token",
            sidecarCertificate: "-----BEGIN CERTIFICATE-----\nstub\n-----END CERTIFICATE-----",
        });

        // The saved token is never sent to another URL, scheme or port.
        const fetchSpy = vi.fn();
        vi.stubGlobal("fetch", fetchSpy);

        for (const sidecarUrl of [
            "http://attacker.internal",
            "https://sidebar.internal",
            "http://sidebar.internal:8080",
        ])
            await expect(
                call(clusterRouter.updateSidecar, { clusterId: id, sidecarUrl }, { context }),
                sidecarUrl,
            ).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: "Re-enter the token when changing the sidecar URL.",
            });

        expect(fetchSpy).not.toHaveBeenCalled();

        // Unreachable update is rejected and leaves the saved row intact.
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw networkError("ECONNREFUSED", "connect ECONNREFUSED");
            }),
        );

        await expect(
            call(
                clusterRouter.updateSidecar,
                {
                    clusterId: id,
                    sidecarUrl: "http://still-wrong.internal",
                    sidecarToken: "new-token",
                },
                { context },
            ),
        ).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Can't reach the sidecar at still-wrong.internal: nothing is listening there.",
        });

        const [unchanged] = await db.select().from(clusters).where(eq(clusters.id, id));
        expect(unchanged?.sidecarUrl).toBe("http://sidebar.internal");
        expect(unchanged?.sidecarCertificate).not.toBeNull();

        // Fixing the URL with a token clears the old pinned cert.
        const seenAuth: (string | null)[] = [];

        vi.stubGlobal(
            "fetch",
            vi.fn(async (request: Request) => {
                seenAuth.push(request.headers.get("authorization"));

                return new Response(JSON.stringify(healthyDiagnostics), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }),
        );

        const updated = await call(
            clusterRouter.updateSidecar,
            { clusterId: id, sidecarUrl: "http://sidecar.internal", sidecarToken: "new-token" },
            { context },
        );

        expect(updated.sidecarUrl).toBe("http://sidecar.internal");
        expect(updated).not.toHaveProperty("sidecarToken");
        expect(seenAuth).toEqual(["Bearer new-token"]);

        const [saved] = await db.select().from(clusters).where(eq(clusters.id, id));
        expect(saved?.sidecarUrl).toBe("http://sidecar.internal");
        expect(saved?.sidecarToken).toBe("new-token");
        expect(saved?.sidecarCertificate).toBeNull();
    });

    it("preserves a pinned certificate when only rotating the token on the same URL", async () => {
        const id = randomUUID();
        const cert = "-----BEGIN CERTIFICATE-----\nstub\n-----END CERTIFICATE-----";

        await db.insert(clusters).values({
            id,
            name: "Pinned",
            organizationId,
            sidecarUrl: "https://10.210.0.2:51443",
            sidecarToken: "old-token",
            sidecarCertificate: cert,
        });

        const seenOptions: uncloud.UcClientOptions[] = [];

        const fakeClient = {
            GET: async () => ({
                response: new Response(null, { status: 200 }),
                data: healthyDiagnostics,
            }),
        };

        vi.spyOn(uncloud, "ucClient").mockImplementation((_url, options = {}) => {
            seenOptions.push(options);

            // SAFETY: checkSidecar only calls GET("/api/v1/cluster/diagnostics").
            return fakeClient as typeof fakeClient & ReturnType<typeof uncloud.ucClient>;
        });

        await call(
            clusterRouter.updateSidecar,
            {
                clusterId: id,
                sidecarUrl: "https://10.210.0.2:51443",
                sidecarToken: "new-token",
            },
            { context },
        );

        expect(seenOptions).toEqual([{ token: "new-token", certificate: cert }]);

        const [saved] = await db.select().from(clusters).where(eq(clusters.id, id));
        expect(saved?.sidecarToken).toBe("new-token");
        expect(saved?.sidecarCertificate).toBe(cert);
    });

    it("refuses updateSidecar for Kubernetes clusters and clusters still setting up", async () => {
        const kubeId = randomUUID();
        const setupId = randomUUID();

        await db.insert(clusters).values([
            { id: kubeId, name: "Kube", kind: "kubernetes", organizationId },
            {
                id: setupId,
                name: "SettingUp",
                organizationId,
                sidecarUrl: "https://10.210.0.3:51443",
                sidecarToken: "token",
                provisioning: {
                    host: "10.210.0.3",
                    port: 22,
                    user: "root",
                    publicKey: "ssh-ed25519 AAAA test",
                    initState: "none",
                    caddyStorage: false,
                },
            },
        ]);

        await expect(
            call(
                clusterRouter.updateSidecar,
                { clusterId: kubeId, sidecarUrl: "http://sidecar.internal" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

        await expect(
            call(
                clusterRouter.updateSidecar,
                { clusterId: setupId, sidecarUrl: "http://sidecar.internal" },
                { context },
            ),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    });

    it("surfaces the real sidecar error in getCluster and uncloudMiddleware procedures", async () => {
        const id = randomUUID();

        await db.insert(clusters).values({
            id,
            name: "Unreachable",
            organizationId,
            sidecarUrl: "http://sidebar.internal",
            sidecarToken: "token",
        });

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw networkError("ENOTFOUND", "getaddrinfo ENOTFOUND sidebar.internal");
            }),
        );

        const cluster = await call(clusterRouter.getCluster, { clusterId: id }, { context });
        expect(cluster.diagnostics).toBeNull();
        expect(cluster.diagnosticsError).toBe(
            "Can't reach the sidecar at sidebar.internal: the name doesn't resolve.",
        );

        await expect(
            call(clusterRouter.getInitializationOptions, { clusterId: id }, { context }),
        ).rejects.toMatchObject({
            code: "BAD_GATEWAY",
            message: "Can't reach the sidecar at sidebar.internal: the name doesn't resolve.",
        });

        await expect(
            call(
                clusterRouter.setDomain,
                { clusterId: id, domain: "apps.example.com" },
                { context },
            ),
        ).rejects.toMatchObject({
            code: "BAD_GATEWAY",
            message: "Can't reach the sidecar at sidebar.internal: the name doesn't resolve.",
        });
    });
});
