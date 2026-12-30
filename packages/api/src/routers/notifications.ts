import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { notificationChannels, type NotificationDelivery } from "@clowder/db/schema/index";
import { testNotice } from "@clowder/workflows/notifications/notice";
import { deliverNotice, readChannelConfig } from "@clowder/workflows/notifications/send";
import { and, asc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { audit } from "../audit";
import { organizationProcedure } from "..";
import { hasScope, scope, type Access } from "../scopes";
import { HIDDEN_VALUE } from "../secrets";

const id = v.pipe(v.string(), v.uuid());

const text = (max: number) => v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

const httpUrl = v.pipe(
    text(2048),
    v.url("Enter a full URL."),
    v.regex(/^https?:\/\//iu, "Use an http or https URL."),
);

// Fixed hosts are checked here; user-chosen hosts are checked when the request connects.
const config = v.variant("type", [
    v.object({
        type: v.literal("discord"),
        webhookUrl: v.pipe(
            text(2048),
            v.regex(
                /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+(?:\?[^\s#]*)?$/u,
                "Enter a Discord webhook URL.",
            ),
        ),
    }),
    v.object({
        type: v.literal("slack"),
        webhookUrl: v.pipe(
            text(2048),
            v.regex(
                /^https:\/\/hooks\.slack\.com\/services\/\w+\/\w+\/\w+$/u,
                "Enter a Slack incoming webhook URL.",
            ),
        ),
    }),
    v.object({
        type: v.literal("telegram"),
        botToken: v.pipe(text(256), v.regex(/^\d+:[\w-]+$/u, "Enter the token from @BotFather.")),
        chatId: v.pipe(
            text(64),
            v.regex(/^(?:-?\d+|@\w{5,})$/u, "Enter a numeric chat ID or @channelname."),
        ),
    }),
    v.object({
        type: v.literal("ntfy"),
        serverUrl: httpUrl,
        topic: v.pipe(
            text(64),
            v.regex(/^[\w-]+$/u, "Topics are letters, numbers, dashes and underscores."),
        ),
        token: v.optional(text(256)),
    }),
    v.object({
        type: v.literal("gchat"),
        webhookUrl: v.pipe(
            text(2048),
            v.regex(
                /^https:\/\/chat\.googleapis\.com\/v1\/spaces\/[^/\s]+\/messages\?\S+$/u,
                "Enter a Google Chat webhook URL.",
            ),
        ),
    }),
    v.object({ type: v.literal("webhook"), url: httpUrl, secret: v.optional(text(256)) }),
]);

const events = v.pipe(
    v.array(
        v.picklist([
            "deployment.failed",
            "deployment.succeeded",
            "cluster.unhealthy",
            "cluster.recovered",
            "backup.failed",
            "backup.recovered",
            "resource.crashing",
            "resource.recovered",
        ]),
    ),
    v.minLength(1, "Pick at least one event."),
    v.maxLength(8),
);

const channelColumns = {
    id: notificationChannels.id,
    name: notificationChannels.name,
    type: notificationChannels.type,
    events: notificationChannels.events,
    enabled: notificationChannels.enabled,
    lastDelivery: notificationChannels.lastDelivery,
};

function notFound() {
    return new ORPCError("NOT_FOUND", { message: "Notification channel not found." });
}

/**
 * The title of a last message names what it was about, so only who may read all of that gets it.
 * Everyone else learns what kind of message it was. Why it failed may quote the destination, which is
 * for who can change it.
 */
function visibleChannel<Channel extends { lastDelivery: NotificationDelivery | null }>(
    { grants }: Access,
    { lastDelivery, ...channel }: Channel,
) {
    const readsAll = (["resources", "clusters", "volumes", "sandboxes"] as const).every((domain) =>
        hasScope(grants, { domain, action: "read", orgWideOnly: true }),
    );

    const edits = hasScope(grants, { domain: "notifications", action: "write" });

    return {
        ...channel,
        lastDelivery: lastDelivery && {
            ...lastDelivery,
            title: readsAll || lastDelivery.event === "test" ? lastDelivery.title : null,
            error: lastDelivery.error && !edits ? HIDDEN_VALUE : lastDelivery.error,
        },
    };
}

/** A saved destination with some of its fields replaced. */
function replacedConfig(stored: string, changes: Record<string, string>) {
    const saved = readChannelConfig(stored);

    // A token or signing secret stays with the server it was entered for.
    const moved = "serverUrl" in changes || "url" in changes;

    return {
        ...saved,
        ...(moved && { token: undefined, secret: undefined }),
        ...changes,
        type: saved.type,
    };
}

async function getChannel(
    db: Pick<Database, "select">,
    organizationId: string,
    channelId: string,
    { lock = false } = {},
) {
    const query = db
        .select({
            id: notificationChannels.id,
            name: notificationChannels.name,
            config: notificationChannels.config,
        })
        .from(notificationChannels)
        .where(
            and(
                eq(notificationChannels.id, channelId),
                eq(notificationChannels.organizationId, organizationId),
            ),
        )
        .limit(1);

    const [channel] = await (lock ? query.for("update") : query);

    if (!channel) throw notFound();

    return channel;
}

export const notificationsRouter = {
    // Never returns the destination: webhook URLs and tokens are credentials.
    list: organizationProcedure
        .meta(scope("notifications", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const channels = await db
                .select(channelColumns)
                .from(notificationChannels)
                .where(eq(notificationChannels.organizationId, organizationId))
                .orderBy(asc(notificationChannels.name));

            return channels.map((channel) => visibleChannel(access, channel));
        }),
    create: organizationProcedure
        .meta(scope("notifications", "write"))
        .meta(audit("notification_channel.create", "notification_channel"))
        .input(v.object({ name: text(100), events, config }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const [created] = await db
                .insert(notificationChannels)
                .values({
                    id: randomUUID(),
                    organizationId,
                    name: input.name,
                    type: input.config.type,
                    config: JSON.stringify(input.config),
                    events: [...new Set(input.events)],
                })
                .returning(channelColumns);

            return visibleChannel(access, created!);
        }),
    update: organizationProcedure
        .meta(scope("notifications", "write"))
        .meta(audit("notification_channel.update", "notification_channel"))
        .input(
            v.object({
                channelId: id,
                name: text(100),
                events,
                /**
                 * Only the fields to replace. The rest keep their saved value, which is never shown,
                 * except that a new server never gets the token or secret of the old one.
                 */
                destination: v.optional(v.record(v.string(), v.string())),
            }),
        )
        .handler(({ context: { access, db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                // Locked, so two people replacing different fields both get theirs.
                const channel = await getChannel(tx, organizationId, input.channelId, {
                    lock: true,
                });

                const replaced =
                    input.destination &&
                    v.safeParse(config, replacedConfig(channel.config, input.destination));

                if (replaced && !replaced.success)
                    throw new ORPCError("BAD_REQUEST", { message: replaced.issues[0].message });

                const [updated] = await tx
                    .update(notificationChannels)
                    .set({
                        name: input.name,
                        events: [...new Set(input.events)],
                        // What the last message ran into says nothing about a new destination.
                        ...(replaced && {
                            config: JSON.stringify(replaced.output),
                            lastDelivery: null,
                        }),
                    })
                    .where(eq(notificationChannels.id, channel.id))
                    .returning(channelColumns);

                return visibleChannel(access, updated!);
            }),
        ),
    setEnabled: organizationProcedure
        .meta(scope("notifications", "write"))
        .meta(audit("notification_channel.set_enabled", "notification_channel", ["enabled"]))
        .input(v.object({ channelId: id, enabled: v.boolean() }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const [updated] = await db
                .update(notificationChannels)
                .set({ enabled: input.enabled })
                .where(
                    and(
                        eq(notificationChannels.id, input.channelId),
                        eq(notificationChannels.organizationId, organizationId),
                    ),
                )
                .returning(channelColumns);

            if (!updated) throw notFound();

            return visibleChannel(access, updated);
        }),
    remove: organizationProcedure
        .meta(scope("notifications", "write"))
        .meta(audit("notification_channel.delete", "notification_channel"))
        .input(v.object({ channelId: id }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [removed] = await db
                .delete(notificationChannels)
                .where(
                    and(
                        eq(notificationChannels.id, input.channelId),
                        eq(notificationChannels.organizationId, organizationId),
                    ),
                )
                .returning({ id: notificationChannels.id });

            if (!removed) throw notFound();

            return removed;
        }),
    // Sends right away, so the dialog can show whether the destination works.
    test: organizationProcedure
        .meta(scope("notifications", "write"))
        .input(v.object({ channelId: id }))
        .handler(async ({ context: { db, organizationId }, input, signal }) => {
            const channel = await getChannel(db, organizationId, input.channelId);

            try {
                await deliverNotice(db, channel, testNotice(channel.name), signal);
            } catch (error) {
                throw new ORPCError("BAD_GATEWAY", {
                    message: `Sending failed: ${error instanceof Error ? error.message : "unknown error"}`,
                });
            }
        }),
};
