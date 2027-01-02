import { createHash } from "node:crypto";
import { appUrl, instancePingEnabled } from "@clowder/config/env";

/** The minute of the UTC day this install pings at. It differs between installs and survives restarts. */
function pingMinute() {
    return (
        createHash("sha256")
            .update(appUrl() ?? "")
            .digest()
            .readUInt32BE() % 1440
    );
}

export function instancePingCron() {
    const minute = pingMinute();

    return `${minute % 60} ${Math.floor(minute / 60)} * * *`;
}

/** Tells clowder.run that one more install is running. It says nothing about which one. */
export async function pingInstance(signal: AbortSignal) {
    if (!instancePingEnabled()) return;

    const now = new Date();

    // After downtime the queue runs the ping it missed. Before today's minute that one is from an
    // earlier day, and today's own ping is still to come.
    if (now.getUTCHours() * 60 + now.getUTCMinutes() < pingMinute()) return;

    // A missed ping only makes that day's count one lower, and offline installs miss every one.
    await fetch("https://clowder.run/ping", {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).catch(() => {});
}
