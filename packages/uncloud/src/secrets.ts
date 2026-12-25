import { open, seal } from "@clowder/config/aes-gcm";
import { hkdfSync } from "node:crypto";

// A pre-release build of the Clowder rename re-encrypted passwords under "clowder"; reads accept both.
function encryptionKey(secret: string, clusterId: string, label = "stoat") {
    if (secret.length < 32) throw new Error("APP_SECRET must contain at least 32 characters.");

    return Buffer.from(
        hkdfSync("sha256", secret, clusterId, `${label}/monitoring/password/v1`, 32),
    );
}

export function encryptMonitoringPassword(password: string, secret: string, clusterId: string) {
    return `v1.${seal(encryptionKey(secret, clusterId), password, Buffer.from(clusterId))}`;
}

export function decryptMonitoringPassword(value: string, secret: string, clusterId: string) {
    const parts = value.split(".");
    const [version, nonce, tag, data] = parts;

    if (parts.length !== 4 || version !== "v1" || !nonce || !tag || !data)
        throw new Error("Invalid monitoring credential envelope.");

    try {
        return openPassword(nonce, tag, data, secret, clusterId, "stoat");
    } catch {
        return openPassword(nonce, tag, data, secret, clusterId, "clowder");
    }
}

function openPassword(
    nonce: string,
    tag: string,
    data: string,
    secret: string,
    clusterId: string,
    label: string,
) {
    return open(
        encryptionKey(secret, clusterId, label),
        Buffer.from(nonce, "base64url"),
        Buffer.from(tag, "base64url"),
        Buffer.from(data, "base64url"),
        Buffer.from(clusterId),
    );
}
