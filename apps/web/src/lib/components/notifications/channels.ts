import type { AppRouterClient } from "@clowder/api/routers/index";
import type { NotificationChannelType, NotificationEvent } from "@clowder/db/schema/index";

export type Channel = Awaited<ReturnType<AppRouterClient["notifications"]["list"]>>[number];

type ChannelField = {
    key: string;
    label: string;
    placeholder: string;
    optional?: boolean;
    secret?: boolean;
    hint?: string;
};

/** What can be notified, and what each needs to be reached. */
export const channelTypes: Record<
    NotificationChannelType,
    { label: string; fields: ChannelField[] }
> = {
    discord: {
        label: "Discord",
        fields: [
            {
                key: "webhookUrl",
                label: "Webhook URL",
                placeholder: "https://discord.com/api/webhooks/…",
                secret: true,
                hint: "Channel settings → Integrations → Webhooks.",
            },
        ],
    },
    slack: {
        label: "Slack",
        fields: [
            {
                key: "webhookUrl",
                label: "Webhook URL",
                placeholder: "https://hooks.slack.com/services/…",
                secret: true,
                hint: "Your Slack app → Incoming Webhooks.",
            },
        ],
    },
    telegram: {
        label: "Telegram",
        fields: [
            {
                key: "botToken",
                label: "Bot token",
                placeholder: "123456789:AA…",
                secret: true,
                hint: "From @BotFather. Add the bot to the chat first.",
            },
            {
                key: "chatId",
                label: "Chat ID",
                placeholder: "-1001234567890 or @channel",
            },
        ],
    },
    ntfy: {
        label: "ntfy",
        fields: [
            {
                key: "serverUrl",
                label: "Server URL",
                placeholder: "https://ntfy.sh",
            },
            {
                key: "topic",
                label: "Topic",
                placeholder: "clowder-deployments",
            },
            {
                key: "token",
                label: "Access token",
                placeholder: "tk_…",
                optional: true,
                secret: true,
            },
        ],
    },
    gchat: {
        label: "Google Chat",
        fields: [
            {
                key: "webhookUrl",
                label: "Webhook URL",
                placeholder: "https://chat.googleapis.com/v1/spaces/…",
                secret: true,
                hint: "Space → Apps & integrations → Webhooks.",
            },
        ],
    },
    webhook: {
        label: "Webhook",
        fields: [
            {
                key: "url",
                label: "URL",
                placeholder: "https://example.com/hooks/clowder",
            },
            {
                key: "secret",
                label: "Signing secret",
                placeholder: "A long random string",
                optional: true,
                secret: true,
                hint: "Adds X-Clowder-Signature: sha256= HMAC of “timestamp.body”, with the timestamp in X-Clowder-Timestamp.",
            },
        ],
    },
};

// SAFETY: a record's keys are its key type.
export const channelTypeIds = Object.keys(channelTypes) as NotificationChannelType[];

/** Every event, under what it's about. */
export const eventGroups: {
    label: string;
    events: { value: NotificationEvent; label: string }[];
}[] = [
    {
        label: "Deployments",
        events: [
            { value: "deployment.failed", label: "Failed" },
            { value: "deployment.succeeded", label: "Succeeded" },
        ],
    },
    {
        label: "Resources",
        events: [
            { value: "resource.crashing", label: "Crash looping" },
            { value: "resource.recovered", label: "Recovered" },
        ],
    },
    {
        label: "Clusters",
        events: [
            { value: "cluster.unhealthy", label: "Unhealthy" },
            { value: "cluster.recovered", label: "Recovered" },
        ],
    },
    {
        label: "Backups",
        events: [
            { value: "backup.failed", label: "Failed" },
            { value: "backup.recovered", label: "Recovered" },
        ],
    },
];

export const allEvents = eventGroups.flatMap(({ events }) => events.map(({ value }) => value));

/** The groups a channel gets something of, like `Deployments failed, succeeded`. */
export function eventSummary(events: NotificationEvent[]) {
    return eventGroups.flatMap(({ label, events: all }) => {
        const names = all
            .filter(({ value }) => events.includes(value))
            .map((event) => event.label.toLowerCase());

        return names.length ? [{ label, names: names.join(", ") }] : [];
    });
}

/** What a channel's last message was about: its title, or only its kind when that names what the viewer can't see. */
export function deliveryTitle({ event, title }: NonNullable<Channel["lastDelivery"]>) {
    if (title !== null || event === "test") return title ?? "Test notification";

    const [kind] = eventSummary([event]);

    return kind ? `${kind.label} ${kind.names}` : "Notification";
}

/** Whether messages reach a channel, as far as its last one tells. */
export function channelStatus({ enabled, lastDelivery }: Channel) {
    if (!enabled) return { label: "Paused", variant: "secondary" } as const;

    if (!lastDelivery) return { label: "Active", variant: "secondary" } as const;

    return lastDelivery.error
        ? ({ label: "Failing", variant: "error" } as const)
        : ({ label: "Working", variant: "success" } as const);
}
