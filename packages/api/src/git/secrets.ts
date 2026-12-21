import { open, seal } from "@clowder/config/aes-gcm";
import { appSecret } from "@clowder/config/env";
import { hkdfSync, randomBytes } from "node:crypto";
import * as v from "valibot";

import type { GitCredentials } from "./index";

type Scope = { organizationId: string; connectionId: string };

const domain = "stoat/git-credentials/v1";

// A pre-release build of the Clowder rename re-encrypted credentials under this; reads accept both.
const renamedDomain = "clowder/git-credentials/v1";

const credentialField = v.optional(
    v.pipe(
        v.string(),
        v.check((value) => Buffer.byteLength(value) <= 128 * 1024),
    ),
);

const credentialsSchema = v.strictObject({
    username: credentialField,
    password: credentialField,
    privateKey: credentialField,
    knownHosts: credentialField,
    oauthProviderId: credentialField,
    refreshToken: credentialField,
    expiresAt: credentialField,
});

const scopeSchema = v.object({
    organizationId: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)),
    connectionId: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)),
});

function keyMaterial(scope: Scope, salt: Buffer, label = domain) {
    const secret = appSecret();

    if (!v.is(scopeSchema, scope)) {
        throw new Error("Invalid Git credential scope");
    }

    const context = Buffer.from(JSON.stringify([label, scope.organizationId, scope.connectionId]));

    return { context, key: hkdfSync("sha256", secret, salt, context, 32) };
}

export function encryptGitCredentials(credentials: GitCredentials, scope: Scope): string {
    const parsed = v.safeParse(credentialsSchema, credentials);

    if (!parsed.success) throw new Error("Invalid Git credentials");
    const plaintext = JSON.stringify(parsed.output);

    if (Buffer.byteLength(plaintext) > 512 * 1024)
        throw new Error("Git credentials exceed storage limits");
    const salt = randomBytes(32);
    const { key, context } = keyMaterial(scope, salt);

    return `v1.${salt.toString("base64url")}.${seal(key, plaintext, context)}`;
}

export function decryptGitCredentials(envelope: string, scope: Scope): GitCredentials {
    try {
        if (!v.is(v.pipe(v.string(), v.maxLength(1024 * 1024)), envelope)) throw new Error();
        const parts = envelope.split(".");

        if (parts.length !== 5 || parts[0] !== "v1") throw new Error();

        const decoded = parts.slice(1).map((part) => {
            const bytes = Buffer.from(part, "base64url");

            if (!part || bytes.toString("base64url") !== part) throw new Error();

            return bytes;
        });

        const [salt, nonce, tag, ciphertext] = decoded;

        if (
            !salt ||
            salt.length !== 32 ||
            !nonce ||
            nonce.length !== 12 ||
            !tag ||
            tag.length !== 16 ||
            !ciphertext
        ) {
            throw new Error();
        }

        const openUnder = (label: string) => {
            const { key, context } = keyMaterial(scope, salt, label);

            return open(key, nonce, tag, ciphertext, context);
        };

        let plaintext: string;

        try {
            plaintext = openUnder(domain);
        } catch {
            plaintext = openUnder(renamedDomain);
        }

        return v.parse(credentialsSchema, JSON.parse(plaintext));
    } catch {
        // Never attach crypto errors or the encrypted payload as an error cause.
        throw new Error("Unable to decrypt Git credentials");
    }
}
