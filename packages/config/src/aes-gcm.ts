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
 * Throws Node's own error when the key, AAD or bytes don't match. Callers check the tag length:
 * GCM also accepts shortened tags.
 */
export function open(key: CipherKey, nonce: Buffer, tag: Buffer, ciphertext: Buffer, aad?: Buffer) {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);

    if (aad) decipher.setAAD(aad);

    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
