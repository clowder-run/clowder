import { open, seal } from "@clowder/config/aes-gcm";
import { appSecret } from "@clowder/config/env";
import { hkdfSync, randomBytes } from "node:crypto";

// Every secret is bound to where it is stored, so a ciphertext copied to another row fails to open.
export type S3SecretScope =
    | { kind: "connection-credentials"; organizationId: string; connectionId: string }
    | { kind: "connection-api-token"; organizationId: string; connectionId: string }
    | { kind: "bucket-credentials"; resourceId: string };

// A pre-release build of the Clowder rename re-encrypted secrets under "clowder"; reads accept both.
function context(scope: S3SecretScope, label: string) {
    const owner =
        scope.kind === "bucket-credentials"
            ? scope.resourceId
            : `${scope.organizationId}/${scope.connectionId}`;

    return Buffer.from(`${label}/s3/${scope.kind}/v1/${owner}`);
}

function key(scope: S3SecretScope, salt: Buffer, label = "stoat") {
    return {
        key: hkdfSync("sha256", appSecret(), salt, context(scope, label), 32),
        context: context(scope, label),
    };
}

export function encryptS3Secret(plaintext: string, scope: S3SecretScope) {
    const salt = randomBytes(32);
    const material = key(scope, salt);

    return `v1.${salt.toString("base64url")}.${seal(material.key, plaintext, material.context)}`;
}

export function decryptS3Secret(envelope: string, scope: S3SecretScope) {
    try {
        const [version, ...parts] = envelope.split(".");
        const [salt, nonce, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));

        if (
            version !== "v1" ||
            parts.length !== 4 ||
            salt?.length !== 32 ||
            nonce?.length !== 12 ||
            tag?.length !== 16 ||
            !ciphertext
        )
            throw new Error();

        const openUnder = (label: string) => {
            const material = key(scope, salt, label);

            return open(material.key, nonce, tag, ciphertext, material.context);
        };

        try {
            return openUnder("stoat");
        } catch {
            return openUnder("clowder");
        }
    } catch {
        throw new Error("Unable to decrypt S3 secret");
    }
}
