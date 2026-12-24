import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { isBlockedAddress } from "@clowder/config/blocked-address";
import {
    clusters,
    deployments,
    environments,
    member as members,
    memberGrants,
    notificationChannels,
    projects,
    resources,
} from "@clowder/db/schema/index";
import { deploymentNotice, loadSettledDeployment } from "@clowder/workflows/notifications/notice";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { notificationsRouter } from "../../packages/api/src/routers/notifications";
import { insertUserWithOrganization } from "../users";

describe("notifications API", () => {
    const databaseName = `clowder_notify_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let member: Context;
    let outsider: Context;
    let organizationId: string;

    function sessionContext(userId: string, organizationId: string) {
        // SAFETY: these procedures read only the session identity and active organization.
        return {
            db,
            session: { user: { id: userId }, session: { activeOrganizationId: organizationId } },
        } as Context;
    }

    beforeAll(async () => {
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        organizationId = await insertUserWithOrganization(
            db,
            "notify-member",
            "Member",
            "m@example.test",
        );
        member = sessionContext("notify-member", organizationId);
        outsider = sessionContext(
            "notify-outsider",
            await insertUserWithOrganization(db, "notify-outsider", "Outsider", "o@example.test"),
        );
    }, 30_000);

    afterAll(async () => {
        await db?.$client.end();
        await admin?.$client.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        await admin?.$client.end();
    });

    const webhookUrl = "https://discord.com/api/webhooks/123/secret-token";

    const lastDelivery = async (channelId: string, context = member) =>
        (await call(notificationsRouter.list, undefined, { context })).find(
            ({ id }) => id === channelId,
        )!.lastDelivery;

    const storedConfig = async (channelId: string) => {
        const [row] = await db
            .select()
            .from(notificationChannels)
            .where(eq(notificationChannels.id, channelId));

        return JSON.parse(row!.config);
    };

    /** Runs `use` with a channel whose messages `receive` answers. */
    async function withReceiver(
        receive: (response: ServerResponse) => void | Promise<void>,
        use: (channelId: string) => Promise<void>,
    ) {
        // Loopback is refused, so it listens on an address of the machine's own.
        const host = Object.values(networkInterfaces())
            .flat()
            .find((address) => address?.family === "IPv4" && !isBlockedAddress(address.address));

        const receiver = createServer((_request, response) => void receive(response));
        await new Promise<void>((done) => receiver.listen(0, "0.0.0.0", done));

        try {
            // SAFETY: a listening TCP server's address is an object with its port.
            const { port } = receiver.address() as AddressInfo;

            const { id } = await call(
                notificationsRouter.create,
                {
                    name: "Hooks",
                    events: ["deployment.failed"],
                    config: { type: "webhook", url: `http://${host!.address}:${port}/` },
                },
                { context: member },
            );

            await use(id);
        } finally {
            receiver.closeAllConnections();
            receiver.close();
        }
    }

    it("creates, lists without the destination, pauses and removes a channel", async () => {
        const created = await call(
            notificationsRouter.create,
            {
                name: "#deploys",
                events: ["deployment.failed"],
                config: { type: "discord", webhookUrl },
            },
            { context: member },
        );

        const listed = await call(notificationsRouter.list, undefined, { context: member });

        expect(listed).toEqual([
            {
                id: created.id,
                name: "#deploys",
                type: "discord",
                events: ["deployment.failed"],
                enabled: true,
                lastDelivery: null,
            },
        ]);
        expect(JSON.stringify(listed)).not.toContain("secret-token");

        // Matches the worker's lookup of channels that want an event.
        const { rows } = await db.$client.query(
            `SELECT id FROM notification_channels WHERE events @> $1::jsonb`,
            [JSON.stringify(["deployment.failed"])],
        );

        expect(rows).toEqual([{ id: created.id }]);

        await expect(
            call(notificationsRouter.list, undefined, { context: outsider }),
        ).resolves.toEqual([]);
        await expect(
            call(notificationsRouter.remove, { channelId: created.id }, { context: outsider }),
        ).rejects.toThrow(/not found/iu);

        const paused = await call(
            notificationsRouter.setEnabled,
            { channelId: created.id, enabled: false },
            { context: member },
        );

        expect(paused.enabled).toBe(false);
        await call(notificationsRouter.remove, { channelId: created.id }, { context: member });
        await expect(
            call(notificationsRouter.list, undefined, { context: member }),
        ).resolves.toEqual([]);
    });

    it("stores a Slack channel", async () => {
        const created = await call(
            notificationsRouter.create,
            {
                name: "Slack",
                events: ["deployment.failed"],
                config: {
                    type: "slack",
                    webhookUrl: "https://hooks.slack.com/services/T000/B000/XXXX",
                },
            },
            { context: member },
        );

        expect(created.type).toBe("slack");
    });

    it("changes a channel, keeping the parts of its destination that aren't replaced", async () => {
        const created = await call(
            notificationsRouter.create,
            {
                name: "Ops",
                events: ["deployment.failed"],
                config: { type: "telegram", botToken: "123:abc", chatId: "-100" },
            },
            { context: member },
        );

        const change = (
            input: Partial<{ events: ["backup.failed"]; destination: Record<string, string> }>,
            context = member,
        ) =>
            call(
                notificationsRouter.update,
                { channelId: created.id, name: "On call", events: ["backup.failed"], ...input },
                { context },
            );

        await db
            .update(notificationChannels)
            .set({
                lastDelivery: {
                    event: "test",
                    title: "Test",
                    at: new Date().toISOString(),
                    error: "HTTP 404",
                },
            })
            .where(eq(notificationChannels.id, created.id));

        const renamed = await change({});
        expect(renamed).toMatchObject({
            name: "On call",
            events: ["backup.failed"],
            lastDelivery: { error: "HTTP 404" },
        });
        expect(await storedConfig(created.id)).toMatchObject({
            botToken: "123:abc",
            chatId: "-100",
        });

        // A new destination starts over, and can't turn the channel into another kind.
        const moved = await change({ destination: { chatId: "@acme_ops", type: "webhook" } });
        expect(moved.lastDelivery).toBeNull();
        expect(JSON.stringify(moved)).not.toContain("acme_ops");
        expect(await storedConfig(created.id)).toEqual({
            type: "telegram",
            botToken: "123:abc",
            chatId: "@acme_ops",
        });

        // Two people replacing different fields at once both get theirs.
        await Promise.all([
            change({ destination: { chatId: "-200" } }),
            change({ destination: { botToken: "456:def" } }),
        ]);
        expect(await storedConfig(created.id)).toMatchObject({
            botToken: "456:def",
            chatId: "-200",
        });

        await expect(change({ destination: { chatId: "not a chat" } })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Enter a numeric chat ID or @channelname.",
        });
        await expect(change({}, outsider)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("never hands a saved token or signing secret to another server", async () => {
        const moveTo = async (
            config:
                | { type: "ntfy"; serverUrl: string; topic: string; token: string }
                | {
                      type: "webhook";
                      url: string;
                      secret: string;
                  },
            destination: Record<string, string>,
        ) => {
            const { id: channelId } = await call(
                notificationsRouter.create,
                { name: "Phone", events: ["deployment.failed"], config },
                { context: member },
            );

            await call(
                notificationsRouter.update,
                { channelId, name: "Phone", events: ["deployment.failed"], destination },
                { context: member },
            );

            return storedConfig(channelId);
        };

        const phone = {
            type: "ntfy" as const,
            serverUrl: "https://ntfy.acme.dev",
            topic: "ops",
            token: "tk_secret",
        };

        await expect(moveTo(phone, { topic: "on-call" })).resolves.toEqual({
            ...phone,
            topic: "on-call",
        });

        const elsewhere = "https://elsewhere.example.com";

        await expect(moveTo(phone, { serverUrl: elsewhere })).resolves.toEqual({
            type: "ntfy",
            serverUrl: elsewhere,
            topic: "ops",
        });
        await expect(moveTo(phone, { serverUrl: elsewhere, token: "tk_new" })).resolves.toEqual({
            ...phone,
            serverUrl: elsewhere,
            token: "tk_new",
        });
        await expect(
            moveTo(
                { type: "webhook", url: "https://hooks.acme.dev", secret: "signing" },
                { url: elsewhere },
            ),
        ).resolves.toEqual({ type: "webhook", url: elsewhere });
    });

    it("remembers whether a channel's last message arrived", async () => {
        const refused = await call(
            notificationsRouter.create,
            {
                name: "Hooks",
                events: ["deployment.failed"],
                config: { type: "webhook", url: "http://127.0.0.1:9/" },
            },
            { context: member },
        );

        await expect(
            call(notificationsRouter.test, { channelId: refused.id }, { context: member }),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
        expect(await lastDelivery(refused.id)).toMatchObject({
            title: "Test notification",
            error: "127.0.0.1 is an address Clowder won't call.",
        });

        let status = 404;

        await withReceiver(
            (response) => void response.writeHead(status).end(),
            async (channelId) => {
                const send = () =>
                    call(notificationsRouter.test, { channelId }, { context: member });

                await expect(send()).rejects.toThrow(/HTTP 404/u);
                expect(await lastDelivery(channelId)).toMatchObject({
                    error: expect.stringContaining("404"),
                });

                status = 204;
                await send();
                expect(await lastDelivery(channelId)).toMatchObject({
                    title: "Test notification",
                    error: null,
                });
            },
        );
    });

    it("doesn't blame a new destination, or one that was cut short, for an old message", async () => {
        const send = (channelId: string, signal?: AbortSignal) =>
            call(notificationsRouter.test, { channelId }, { context: member, signal });

        let replaced = "";

        await withReceiver(
            async (response) => {
                // Someone replaces the destination while this message is on its way to the old one.
                await call(
                    notificationsRouter.update,
                    {
                        channelId: replaced,
                        name: "Hooks",
                        events: ["deployment.failed"],
                        destination: { url: "https://hooks.example.com" },
                    },
                    { context: member },
                );
                response.writeHead(500).end();
            },
            async (channelId) => {
                replaced = channelId;
                await expect(send(channelId)).rejects.toThrow(/HTTP 500/u);
                expect(await lastDelivery(channelId)).toBeNull();
            },
        );

        await withReceiver(
            () => {},
            async (channelId) => {
                await expect(send(channelId, AbortSignal.timeout(100))).rejects.toThrow();
                expect(await lastDelivery(channelId)).toBeNull();
            },
        );
    });

    it("names what a last message was about only to who may read everything", async () => {
        const { id: channelId } = await call(
            notificationsRouter.create,
            {
                name: "Deploys",
                events: ["deployment.failed"],
                config: { type: "discord", webhookUrl },
            },
            { context: member },
        );

        const sent = {
            event: "deployment.failed" as const,
            title: "secret-project failed to deploy",
            at: "2026-12-24T09:30:00.000Z",
            error: "getaddrinfo ENOTFOUND hooks.lan",
        };

        await db
            .update(notificationChannels)
            .set({ lastDelivery: sent })
            .where(eq(notificationChannels.id, channelId));

        await db.$client.query(
            `INSERT INTO "user" (id, name, email) VALUES ('notify-limited', 'Limited', 'l@example.test')`,
        );
        await db.insert(members).values({
            id: "notify-limited",
            organizationId,
            userId: "notify-limited",
            role: "member",
            createdAt: new Date(),
        });
        await db
            .update(memberGrants)
            .set({ permissions: { notifications: ["read", "write"], resources: ["read"] } })
            .where(eq(memberGrants.memberId, "notify-limited"));

        const limited = sessionContext("notify-limited", organizationId);

        expect(await lastDelivery(channelId)).toEqual(sent);
        expect(await lastDelivery(channelId, limited)).toEqual({ ...sent, title: null });

        const paused = await call(
            notificationsRouter.setEnabled,
            { channelId, enabled: false },
            { context: limited },
        );

        expect(paused.lastDelivery!.title).toBeNull();

        await db
            .update(memberGrants)
            .set({ permissions: { notifications: ["read"] } })
            .where(eq(memberGrants.memberId, "notify-limited"));
        expect(await lastDelivery(channelId, limited)).toEqual({
            ...sent,
            title: null,
            error: "(hidden)",
        });
    });

    it("names the environment a deployment ran in", async () => {
        const clusterId = randomUUID();
        const projectId = randomUUID();
        const environmentId = randomUUID();
        const resourceId = randomUUID();
        const deploymentId = randomUUID();

        await db.insert(clusters).values({
            id: clusterId,
            name: "prod",
            organizationId: member.session!.session.activeOrganizationId!,
        });
        await db.insert(projects).values({ id: projectId, name: "Shop", clusterId });
        await db.insert(environments).values({ id: environmentId, projectId, name: "staging" });
        await db
            .insert(resources)
            .values({ id: resourceId, name: "api", projectId, environmentId });
        await db.insert(deployments).values({
            id: deploymentId,
            clusterId,
            resourceId,
            name: "DeployResource",
            status: "ready",
            jobId: deploymentId,
        });

        const notice = deploymentNotice((await loadSettledDeployment(db, deploymentId))!)!;

        expect(notice.facts).toContainEqual({ label: "Environment", value: "staging" });
        expect(notice.deployment!.environment).toEqual({ id: environmentId, name: "staging" });
    });

    it("rejects destinations outside a service's own host", async () => {
        await expect(
            call(
                notificationsRouter.create,
                {
                    name: "Sneaky",
                    events: ["deployment.failed"],
                    config: {
                        type: "discord",
                        webhookUrl: "https://evil.example.com/api/webhooks/1/x",
                    },
                },
                { context: member },
            ),
        ).rejects.toThrow();
        await expect(
            call(
                notificationsRouter.create,
                {
                    name: "No events",
                    events: [],
                    config: { type: "webhook", url: "https://hooks.example.com" },
                },
                { context: member },
            ),
        ).rejects.toThrow();
    });
});
