import { openSalted, sealSalted } from "@clowder/config/aes-gcm";
import { appSecret } from "@clowder/config/env";
import { hkdfSync } from "node:crypto";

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

function material(scope: S3SecretScope, salt: Buffer, label = "stoat") {
    const owner = context(scope, label);

    return {
        key: Buffer.from(hkdfSync("sha256", appSecret(), salt, owner, 32)),
        context: owner,
    };
}

export function encryptS3Secret(plaintext: string, scope: S3SecretScope) {
    return sealSalted(plaintext, (salt) => material(scope, salt));
}

export function decryptS3Secret(envelope: string, scope: S3SecretScope) {
    try {
        return openSalted(envelope, ["stoat", "clowder"], (salt, label) =>
            material(scope, salt, label),
        );
    } catch {
        throw new Error("Unable to decrypt S3 secret");
    }
}
