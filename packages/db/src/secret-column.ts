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

    const [salt, nonce, tag, ciphertext] = stored
        .slice(PREFIX.length)
        .split(".")
        .map((part) => Buffer.from(part, "base64url"));

    if (!salt || !nonce || !tag || !ciphertext)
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

// Settings without a string `env`, like `{"env": null}`, stay as they are.
const mapEnv = (settings: ResourceSettings, map: (env: string) => string): ResourceSettings =>
    v.is(withEnv, settings) ? { ...settings, env: map(settings.env) } : settings;

/** Decrypts settings read with raw SQL, which skips the column type below. */
export const decryptResourceSettings = (settings: ResourceSettings) =>
    mapEnv(settings, decryptVariables);

/**
 * `resources.settings`: jsonb whose `env`, the resource's Variables, is encrypted at rest. Raw SQL
 * skips this, so whatever writes `env` with it passes `encryptVariables(...)`.
 */
export function resourceSettings(name: string) {
    return customType<{ data: ResourceSettings; driverData: string | ResourceSettings }>({
        dataType: () => "jsonb",
        toDriver: (settings) => JSON.stringify(mapEnv(settings, encryptVariables)),
        // node-postgres parses jsonb already; a string only arrives through other drivers.
        fromDriver: (stored) =>
            decryptResourceSettings(v.is(v.string(), stored) ? JSON.parse(stored) : stored),
    })(name);
}
