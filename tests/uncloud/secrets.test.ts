import { describe, expect, it } from "vite-plus/test";
import {
    decryptMonitoringPassword,
    encryptMonitoringPassword,
} from "../../packages/uncloud/src/secrets";

describe("monitoring credentials", () => {
    const key = "a-secure-test-encryption-key-32-characters";
    it("encrypts credentials with randomized authenticated encryption scoped to the cluster", () => {
        const encrypted = encryptMonitoringPassword("password", key, "cluster-a");
        expect(encrypted).not.toContain("password");
        expect(encrypted).not.toBe(encryptMonitoringPassword("password", key, "cluster-a"));
        expect(decryptMonitoringPassword(encrypted, key, "cluster-a")).toBe("password");
        expect(() => decryptMonitoringPassword(encrypted, key, "cluster-b")).toThrow();
        expect(() => decryptMonitoringPassword(encrypted, `${key}x`, "cluster-a")).toThrow();
        expect(() =>
            decryptMonitoringPassword(`${encrypted.slice(0, -2)}xx`, key, "cluster-a"),
        ).toThrow();

        // Reject shortened AES-GCM auth tags (<16 bytes) and non-12-byte nonces.
        const [version, nonce, tag, ciphertext] = encrypted.split(".");
        const shortTag = Buffer.from(tag!, "base64url").subarray(0, 8).toString("base64url");
        const shortNonce = Buffer.from(nonce!, "base64url").subarray(0, 8).toString("base64url");

        expect(() =>
            decryptMonitoringPassword(
                [version, nonce, shortTag, ciphertext].join("."),
                key,
                "cluster-a",
            ),
        ).toThrow();
        expect(() =>
            decryptMonitoringPassword(
                [version, shortNonce, tag, ciphertext].join("."),
                key,
                "cluster-a",
            ),
        ).toThrow();
    });
});
