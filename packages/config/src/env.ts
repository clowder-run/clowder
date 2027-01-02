import clowder from "../../../package.json" with { type: "json" };

// The web app validates these through varlock at startup; the packages read them here so every
// check and error message is the same. Each call reads process.env, so tests can stub values.

/** The root secret every encryption and signing key is derived from. */
export function appSecret() {
    const secret = process.env.APP_SECRET;

    if (!secret || Buffer.byteLength(secret) < 32)
        throw new Error("APP_SECRET must contain at least 32 bytes");

    return secret;
}

/** Clowder's public URL, if it is set and parses. */
export function appUrl() {
    const url = process.env.APP_URL;

    return url && URL.canParse(url) ? url : undefined;
}

export function databaseUrl() {
    const url = process.env.DATABASE_URL;

    if (!url) throw new Error("DATABASE_URL is required.");

    return url;
}

/**
 * The backup agent Clowder runs on clusters: the one released with it, unless one is set, as in
 * development. Canaries share package.json's version, so their images set APP_VERSION.
 */
export function backupAgentImage() {
    return (
        process.env.BACKUP_AGENT_IMAGE ||
        `ghcr.io/clowder-run/backup-agent:${process.env.APP_VERSION || clowder.version}`
    );
}

/**
 * Whether this install counts itself once a day. Only released images set APP_VERSION, and anything
 * but true in INSTANCE_PING turns it off. That's also why the web app's .env.schema leaves it out:
 * varlock refuses to start on a value it can't parse.
 */
export function instancePingEnabled() {
    return Boolean(process.env.APP_VERSION) && (process.env.INSTANCE_PING ?? "true") === "true";
}
