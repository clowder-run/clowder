import { open, seal } from "@clowder/config/aes-gcm";
import { appSecret } from "@clowder/config/env";
import { customType } from "drizzle-orm/pg-core";
import { hkdfSync, randomBytes } from "node:crypto";
import * as v from "valibot";

const PREFIX = "enc:v1:";

// A pre-release build of the Clowder rename re-encrypted values under "clowder"; reads accept both.
function key(purpose: string, salt: Buffer, label = "stoat") {
    return Buffer.from(hkdfSync("sha256", appSecret(), salt, `${label}/column/${purpose}/v1`, 32));
}

export function encryptColumnValue(purpose: string, plaintext: string, label = "stoat") {
    const salt = randomBytes(16);

    return `${PREFIX}${salt.toString("base64url")}.${seal(key(purpose, salt, label), plaintext)}`;
}

export function decryptColumnValue(purpose: string, stored: string, label = "stoat") {
    // Rows written before encryption hold the plaintext and keep working until rewritten.
    if (!stored.startsWith(PREFIX)) return stored;

    const parts = stored.slice(PREFIX.length).split(".");

    if (parts.length !== 4) throw new Error(`Stored ${purpose} is not a valid encrypted value.`);

    const [salt, nonce, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));

    if (!salt?.length || nonce?.length !== 12 || tag?.length !== 16 || !ciphertext)
        throw new Error(`Stored ${purpose} is not a valid encrypted value.`);

    const openUnder = (keyLabel: string) =>
        open(key(purpose, salt, keyLabel), nonce, tag, ciphertext);

    try {
        return openUnder(label);
    } catch (error) {
        // Only legacy-labelled columns hold values that pre-release build re-encrypted.
        if (label !== "stoat") throw error;

        return openUnder("clowder");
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

const VARIABLES = "resource-variables";

/** A resource's Variables (`.env` text) as `resources.settings.env` stores them. */
export const encryptVariables = (env: string) =>
    process.env.APP_SECRET ? encryptColumnValue(VARIABLES, env, "clowder") : env;

/** Stored Variables as plain text; ones saved before encryption read back as they are. */
export const decryptVariables = (stored: string) =>
    decryptColumnValue(VARIABLES, stored, "clowder");

const settingsSchema = v.nullable(v.looseObject({}));

const withEnv = v.looseObject({ env: v.string() });

/** A resource's `settings`: its Variables in `env`, plus per-type options like `prefixNames`. */
export type ResourceSettings = v.InferOutput<typeof settingsSchema>;

const withUnreadable = v.looseObject({ env: v.object({ unreadable: v.string() }) });

/**
 * Decrypts settings read with raw SQL, which skips the column type below. Variables that can't be
 * decrypted become `{ unreadable: <stored text> }`, so one bad row doesn't fail every query it's
 * in; `resourceEnv` throws on them. Settings without a string `env` stay as they are.
 */
export function decryptResourceSettings(settings: ResourceSettings): ResourceSettings {
    if (!v.is(withEnv, settings)) return settings;

    try {
        return { ...settings, env: decryptVariables(settings.env) };
    } catch {
        return { ...settings, env: { unreadable: settings.env } };
    }
}

/** Unreadable Variables go back as they were stored, so saving other settings never loses them. */
function encryptResourceSettings(settings: ResourceSettings): ResourceSettings {
    if (v.is(withUnreadable, settings)) return { ...settings, env: settings.env.unreadable };

    return v.is(withEnv, settings)
        ? { ...settings, env: encryptVariables(settings.env) }
        : settings;
}

/** A deployment's copy of the Variables; null when it can't be decrypted, which must never deploy. */
export function deployedVariables(name: string) {
    return customType<{ data: string | null; driverData: string }>({
        dataType: () => "text",
        toDriver: (env) => encryptVariables(env ?? ""),
        fromDriver: (stored) => {
            try {
                return decryptVariables(stored);
            } catch {
                return null;
            }
        },
    })(name);
}

/**
 * `resources.settings`: jsonb whose `env`, the resource's Variables, is encrypted at rest. Raw SQL
 * skips this, so whatever writes `env` with it passes `encryptVariables(...)`.
 */
export function resourceSettings(name: string) {
    return customType<{ data: ResourceSettings; driverData: string | ResourceSettings }>({
        dataType: () => "jsonb",
        toDriver: (settings) => JSON.stringify(encryptResourceSettings(settings)),
        // node-postgres parses jsonb already; a string only arrives through other drivers.
        fromDriver: (stored) =>
            decryptResourceSettings(v.is(v.string(), stored) ? JSON.parse(stored) : stored),
    })(name);
}
