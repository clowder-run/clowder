import { call } from "@orpc/server";
import { createDb } from "@clowder/db";
import { isBlockedAddress } from "@clowder/config/blocked-address";
import {
    clusters,
    deployments,
    environments,
    notificationChannels,
    projects,
    resources,
} from "@clowder/db/schema/index";
import { deploymentNotice, loadSettledDeployment } from "@clowder/workflows/notifications/notice";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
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

        member = sessionContext(
            "notify-member",
            await insertUserWithOrganization(db, "notify-member", "Member", "m@example.test"),
        );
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

        const stored = async () => {
            const [row] = await db
                .select()
                .from(notificationChannels)
                .where(eq(notificationChannels.id, created.id));

            return { ...row!, config: JSON.parse(row!.config) };
        };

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
                lastDelivery: { title: "Test", at: new Date().toISOString(), error: "HTTP 404" },
            })
            .where(eq(notificationChannels.id, created.id));

        const renamed = await change({});
        expect(renamed).toMatchObject({
            name: "On call",
            events: ["backup.failed"],
            lastDelivery: { error: "HTTP 404" },
        });
        expect((await stored()).config).toMatchObject({ botToken: "123:abc", chatId: "-100" });

        // A new destination starts over, and can't turn the channel into another kind.
        const moved = await change({ destination: { chatId: "@acme_ops", type: "webhook" } });
        expect(moved.lastDelivery).toBeNull();
        expect(JSON.stringify(moved)).not.toContain("acme_ops");
        expect((await stored()).config).toEqual({
            type: "telegram",
            botToken: "123:abc",
            chatId: "@acme_ops",
        });

        await expect(change({ destination: { chatId: "not a chat" } })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Enter a numeric chat ID or @channelname.",
        });
        await expect(change({}, outsider)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("remembers whether a channel's last message arrived", async () => {
        const channel = (url: string) =>
            call(
                notificationsRouter.create,
                { name: "Hooks", events: ["deployment.failed"], config: { type: "webhook", url } },
                { context: member },
            );

        const last = async (channelId: string) =>
            (await call(notificationsRouter.list, undefined, { context: member })).find(
                ({ id }) => id === channelId,
            )!.lastDelivery;

        const refused = await channel("http://127.0.0.1:9/");
        await expect(
            call(notificationsRouter.test, { channelId: refused.id }, { context: member }),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
        expect(await last(refused.id)).toMatchObject({
            title: "Test notification",
            error: "127.0.0.1 is an address Clowder won't call.",
        });

        // Loopback is refused, so the receiver listens on an address of the machine's own.
        const host = Object.values(networkInterfaces())
            .flat()
            .find((address) => address?.family === "IPv4" && !isBlockedAddress(address.address));

        let status = 404;
        const receiver = createServer((_request, response) => response.writeHead(status).end());
        await new Promise<void>((done) => receiver.listen(0, "0.0.0.0", done));

        try {
            // SAFETY: a listening TCP server's address is an object with its port.
            const { port } = receiver.address() as AddressInfo;
            const hook = await channel(`http://${host!.address}:${port}/`);

            const send = () =>
                call(notificationsRouter.test, { channelId: hook.id }, { context: member });

            await expect(send()).rejects.toThrow(/HTTP 404/u);
            expect(await last(hook.id)).toMatchObject({ error: expect.stringContaining("404") });

            status = 204;
            await send();
            expect(await last(hook.id)).toMatchObject({ title: "Test notification", error: null });
        } finally {
            receiver.close();
        }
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
