import { createHash } from "node:crypto";
import { appUrl, instancePingEnabled } from "@clowder/config/env";

/** Tells clowder.run that one more install is running. It says nothing about which one. */
export async function pingInstance(signal: AbortSignal) {
    if (!instancePingEnabled()) return;

    // A missed ping only makes that day's count one lower, and offline installs miss every one.
    await fetch("https://clowder.run/ping", {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).catch(() => {});
}

/** Once a day, at a minute that differs between installs and survives restarts. */
export function instancePingCron() {
    const minute =
        createHash("sha256")
            .update(appUrl() ?? "")
            .digest()
            .readUInt32BE() % 1440;

    return `${minute % 60} ${Math.floor(minute / 60)} * * *`;
}
