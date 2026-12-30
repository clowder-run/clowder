import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createDb } from "@clowder/db";
import { clusters, projects } from "@clowder/db/schema/index";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { createMcpServer } from "../../packages/api/src/mcp";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

describe("MCP server at /mcp (PostgreSQL)", () => {
    const databaseName = `clowder_mcp_${randomUUID().replaceAll("-", "")}`;
    const serveMcp = createMcpServer("test", () => {});

    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let context: Context;

    // One stateless JSON-RPC exchange, like an MCP client's POST to /mcp.
    async function rpc(
        method: string,
        params?: { name: string; arguments: Record<string, string | null> },
    ) {
        const response = await serveMcp(
            new Request("http://clowder.test/mcp", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            }),
            context,
        );

        const text = await response.text();
        // Streamable HTTP may answer over SSE; the result is the one `data:` line.
        const json = text.startsWith("{") ? text : (/^data: (.+)$/mu.exec(text)?.[1] ?? text);

        return JSON.parse(json).result;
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

        context = { db, session: null, apiKey: { id: "test-key", name: "test", organizationId } };
    });

    afterAll(async () => {
        await db.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin.$client.end();
    });

    // The route passes createContext's result: no header, an invalid key (apiKey: null) and a
    // session cookie all come without a verified key.
    it("refuses requests without a verified API key, even with a session", async () => {
        const list = () =>
            new Request("http://clowder.test/mcp", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
            });

        // SAFETY: the check reads only apiKey; a signed-in session must not be enough.
        const sessionOnly = {
            db,
            session: { user: { id: "user" }, session: { activeOrganizationId: "org" } },
        } as Context;

        for (const refused of [
            { db, session: null },
            { db, session: null, apiKey: null },
            sessionOnly,
        ])
            expect((await serveMcp(list(), refused)).status).toBe(401);
    });

    it("lists every /api/v1 route as a tool except bucket credentials", async () => {
        const { tools } = await rpc("tools/list");
        const names = tools.map(({ name }: { name: string }) => name);

        expect(names).toEqual(
            expect.arrayContaining(["projects_list", "resources_deploy", "deployments_get"]),
        );
        expect(names).not.toContain("buckets_credentials");
        expect(tools.find(({ name }: { name: string }) => name === "projects_list")).toMatchObject({
            annotations: { readOnlyHint: true },
        });
    });

    it("calls a tool with the key's organization", async () => {
        const listed = await rpc("tools/call", { name: "projects_list", arguments: {} });

        expect(listed.isError, JSON.stringify(listed)).toBeFalsy();
        expect(JSON.stringify(listed.content)).toContain("[]");
    });

    it("sets and clears a resource icon without losing it on a rename", async () => {
        const clusterId = randomUUID();
        const projectId = randomUUID();
        await db.insert(clusters).values({
            id: clusterId,
            name: "Main",
            organizationId: context.apiKey!.organizationId,
            sidecarUrl: "http://127.0.0.1:9",
            sidecarToken: "t",
        });
        await db.insert(projects).values({ id: projectId, clusterId, name: "Shop" });

        async function callTool(name: string, args: Record<string, string | null>) {
            const result = await rpc("tools/call", { name, arguments: args });

            expect(result.isError, JSON.stringify(result.content)).toBeFalsy();

            return JSON.parse(result.content[0].text);
        }

        const { id: resourceId } = await callTool("resources_create", {
            projectId,
            name: "api",
            description: "Backend",
        });

        const icon = "https://example.test/logo.png";

        expect(await callTool("resources_update", { resourceId, icon })).toMatchObject({
            icon,
            description: "Backend",
        });
        await callTool("resources_update", { resourceId, name: "web" });
        expect(await callTool("resources_get", { resourceId })).toMatchObject({
            name: "web",
            icon,
        });
        const [listed] = await callTool("resources_list", { projectId });

        expect(listed).toMatchObject({ id: resourceId, icon });

        // A one-pixel PNG sent inline, without an image host.
        const embedded =
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQKPoJAAJZAZR/r3rIAAAAAElFTkSuQmCC";

        await callTool("resources_update", { resourceId, icon: embedded });
        expect(await callTool("resources_get", { resourceId })).toMatchObject({ icon: embedded });

        await callTool("resources_update", { resourceId, icon: null });
        expect(await callTool("resources_get", { resourceId })).toMatchObject({
            icon: null,
            latestDeployment: null,
        });
    });

    it("reports invalid input as a tool error naming the field", async () => {
        const result = await rpc("tools/call", {
            name: "projects_create",
            arguments: { name: "From an agent" },
        });

        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("clusterId");
    });

    it("reports a missing resource as a tool error the model can read", async () => {
        const result = await rpc("tools/call", {
            name: "resources_get",
            arguments: { resourceId: randomUUID() },
        });

        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("NOT_FOUND");
    });

    it("filters advertised tools to the key's scopes and rejects expired keys", async () => {
        const organizationId = context.apiKey!.organizationId;

        const scopedContext: Context = {
            db,
            session: null,
            apiKey: {
                id: "scoped-key",
                name: "scoped",
                organizationId,
                permissions: { projects: ["read", "write"], sandboxes: ["read", "exec"] },
                targets: { scope: "selected", projects: new Map() },
            },
        };

        const response = await serveMcp(
            new Request("http://clowder.test/mcp", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
            }),
            scopedContext,
        );

        const text = await response.text();
        const json = text.startsWith("{") ? text : (/^data: (.+)$/mu.exec(text)?.[1] ?? text);
        const names: string[] = JSON.parse(json).result.tools.map((t: { name: string }) => t.name);

        expect(names).toEqual(
            expect.arrayContaining(["projects_list", "sandboxes_list", "sandboxes_exec"]),
        );
        // Targeted key cannot create org-wide projects, and lacks resources:deploy / sandboxes:write.
        expect(names).not.toContain("projects_create");
        expect(names).not.toContain("resources_deploy");
        expect(names).not.toContain("sandboxes_create");

        const expiredResponse = await serveMcp(
            new Request("http://clowder.test/mcp", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
            }),
            { db, session: null, apiKey: null, apiKeyExpired: true },
        );

        expect(expiredResponse.status).toBe(401);
        expect(await expiredResponse.json()).toMatchObject({
            message: "This API key has expired.",
        });
    });
});
