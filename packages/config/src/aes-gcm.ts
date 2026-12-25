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
