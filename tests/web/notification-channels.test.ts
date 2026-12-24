import { expect, it } from "vite-plus/test";
import {
    allEvents,
    channelStatus,
    eventSummary,
    type Channel,
} from "../../apps/web/src/lib/components/notifications/channels";

const channel: Channel = {
    id: "channel",
    name: "#deploys",
    type: "slack",
    events: allEvents,
    enabled: true,
    lastDelivery: null,
};

const delivery = { title: "api deployed", at: "2026-12-24T09:30:00.000Z", error: null };

it("sums up the events a channel gets, group by group", () => {
    expect(eventSummary(["backup.failed", "deployment.succeeded", "deployment.failed"])).toEqual([
        { label: "Deployments", names: "failed, succeeded" },
        { label: "Backups", names: "failed" },
    ]);
});

it("tells from the last message whether a channel works", () => {
    const label = (changes: Partial<Channel>) => channelStatus({ ...channel, ...changes }).label;

    expect(label({})).toBe("Active");
    expect(label({ lastDelivery: delivery })).toBe("Working");

    const failed = { ...delivery, error: "The channel responded with HTTP 404." };

    expect(label({ lastDelivery: failed })).toBe("Failing");
    expect(label({ lastDelivery: failed, enabled: false })).toBe("Paused");
});
