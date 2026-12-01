import { appSecret } from "@clowder/config/env";
import { customType } from "drizzle-orm/pg-core";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";

// A pre-release build of the Clowder rename re-encrypted values under "clowder"; reads accept both.
function key(purpose: string, salt: Buffer, label = "stoat") {
    return Buffer.from(hkdfSync("sha256", appSecret(), salt, `${label}/column/${purpose}/v1`, 32));
}

function open(
    purpose: string,
    salt: Buffer,
    nonce: Buffer,
    tag: Buffer,
    ciphertext: Buffer,
    label: string,
) {
    const decipher = createDecipheriv("aes-256-gcm", key(purpose, salt, label), nonce);
    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function encryptColumnValue(purpose: string, plaintext: string, label = "stoat") {
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(purpose, salt, label), nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);

    return `${PREFIX}${[salt, nonce, cipher.getAuthTag(), ciphertext]
        .map((part) => part.toString("base64url"))
        .join(".")}`;
}

export function decryptColumnValue(purpose: string, stored: string, label = "stoat") {
    // Rows written before encryption hold the plaintext and keep working until rewritten.
    if (!stored.startsWith(PREFIX)) return stored;

    const [salt, nonce, tag, ciphertext] = stored
        .slice(PREFIX.length)
        .split(".")
        .map((part) => Buffer.from(part, "base64url"));

    if (!salt || !nonce || !tag || !ciphertext)
        throw new Error(`Stored ${purpose} is not a valid encrypted value.`);

    try {
        return open(purpose, salt, nonce, tag, ciphertext, label);
    } catch (error) {
        // Only legacy-labelled columns hold values that pre-release build re-encrypted.
        if (label !== "stoat") throw error;

        return open(purpose, salt, nonce, tag, ciphertext, "clowder");
    }
}

export function isEncryptedColumnValue(stored: string) {
    return stored.startsWith(PREFIX);
}

/**
 * A text column encrypted with APP_SECRET. Reads and writes stay plain strings in code. Without
 * APP_SECRET (tests that never set it) values are stored as they are, like legacy rows. New columns
 * pass "clowder" as the key label; "stoat" is kept for the columns that already hold data.
 */
export function encryptedText(name: string, purpose: string, label = "stoat") {
    return customType<{ data: string; driverData: string }>({
        dataType: () => "text",
        toDriver: (value) =>
            process.env.APP_SECRET ? encryptColumnValue(purpose, value, label) : value,
        fromDriver: (value) => decryptColumnValue(purpose, value, label),
    })(name);
}
