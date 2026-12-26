// Server-only. The AES-256-GCM steps behind every stored secret. Key derivation, the AAD, what comes
// before the nonce and all validation stay with each caller, because the formats differ.
import { type CipherKey, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Encrypts under a fresh nonce and returns `nonce.tag.ciphertext`, each base64url. */
export function seal(key: CipherKey, plaintext: string, aad?: Buffer) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);

    if (aad) cipher.setAAD(aad);

    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);

    return [nonce, cipher.getAuthTag(), ciphertext]
        .map((part) => part.toString("base64url"))
        .join(".");
}

/**
 * Throws when the nonce/tag length is wrong or when the key, AAD or bytes don't match.
 * Enforces 12-byte nonces and 16-byte GCM authentication tags so shortened tags are rejected.
 */
export function open(key: CipherKey, nonce: Buffer, tag: Buffer, ciphertext: Buffer, aad?: Buffer) {
    if (nonce.length !== 12 || tag.length !== 16)
        throw new Error("Invalid AES-256-GCM nonce or auth tag length.");

    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });

    if (aad) decipher.setAAD(aad);

    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

type Material = { key: CipherKey; context: Buffer };

/** Encrypts under a key derived from a fresh salt and returns `v1.salt.nonce.tag.ciphertext`. */
export function sealSalted(plaintext: string, material: (salt: Buffer) => Material) {
    const salt = randomBytes(32);
    const { key, context } = material(salt);

    return `v1.${salt.toString("base64url")}.${seal(key, plaintext, context)}`;
}

/** Opens what `sealSalted` returned, with the first of `labels` whose key material fits. */
export function openSalted(
    envelope: string,
    labels: readonly string[],
    material: (salt: Buffer, label: string) => Material,
) {
    const [version, ...parts] = envelope.split(".");

    const decoded = parts.map((part) => {
        const bytes = Buffer.from(part, "base64url");

        if (bytes.toString("base64url") !== part) throw new Error("Invalid secret envelope.");

        return bytes;
    });

    const [salt, nonce, tag, ciphertext] = decoded;

    if (
        version !== "v1" ||
        decoded.length !== 4 ||
        salt?.length !== 32 ||
        !nonce ||
        !tag ||
        !ciphertext
    )
        throw new Error("Invalid secret envelope.");

    for (const label of labels) {
        const { key, context } = material(salt, label);

        try {
            return open(key, nonce, tag, ciphertext, context);
        } catch {
            // Sealed under another label, or not at all: the end of the loop says so.
        }
    }

    throw new Error("Unable to open the secret envelope.");
}
