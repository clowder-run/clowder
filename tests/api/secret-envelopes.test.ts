// Ciphertexts sealed by the code before its cipher steps moved to @clowder/config/aes-gcm. They
// stand for secrets already in customers' databases: never regenerate them to make a test pass.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { decryptColumnValue } from "../../packages/db/src/secret-column";
import { decryptGitOAuthClientSecret } from "../../packages/api/src/git/oauth-secrets";
import { decryptGitCredentials } from "../../packages/api/src/git/secrets";
import { decryptS3Secret, type S3SecretScope } from "../../packages/s3/src/secrets";
import { decryptMonitoringPassword } from "../../packages/uncloud/src/secrets";

const secret = "fixed-envelope-test-secret-at-least-32-bytes";

const wrongSecret = `${secret}x`;

const sealed = {
    git: "v1.49IddL1rXs8MxW7Sqas9oj1heArAe6UfinKwjhrCh1o.G_lockW4lL8w7Vbj.imFhV80Tg4EtJTEc0ePWkw.mgZY5bAEaGmz-WeNyW12MQXKmmZJSJMMV9UvKNUmgIPArQ_91H2nF3Szevo__dDjrUzwdYEfxnFS87s",
    oauth: "v1.TyecdbBVxGsWX1oujY_-e6Fsn9cl7kXRtzzieVK2_HI.akOAaV5xroh5J7JC.VJr2bOwJu7J7KcB7fKnl-A.7_Zz5Pj1ICSBn-LcWlLyMU1weg",
    monitoring: "v1.4rzMTHSE-1oSIoJX.6KiunvVIx8dR1CUF_OpxCg.l3vTUShue-ocPpzmAw",
    column: "enc:v1:kgwPGVk19cZ_pdHaFrs_5Q.GE75WxxWW3iE_XPs.gg1u3gBmepGidjoyWDccqg.TbvpdWCxJgxxgkrb4zKFGw",
    columnEmpty: "enc:v1:9LvSN8e92MPkoYff6Dd__A.PdLiw6txcYvU3b5R.qehm01Xgrn5GaJ6yrSwc0Q.",
    columnNew: "enc:v1:YvkNnO4xtTIClk23X2_jfg.tsfvDZ5u9Z7fgbZq.nTl5pbW-RrjfHEFGIbO4Sw.z8GxjaVlLojg",
    s3Connection:
        "v1.DKq0MpaPxmjskSJGelouf09RA6yGx0I6JUnkZokezRg.wZA0IlPOBZOquSf1.U_x72sya3GASZLsvT_cHmg.v69Oq1LJKmYfRD-rEfR6fvWTvQ",
    s3ApiToken:
        "v1.waB6_U3n5ARNUT_s02NEZDbQrwU8xgIWCA8hZEJ0gGA.XXvYPMWecNUWgqxN.w6KzpudC-vVNxwU9VIIFfQ.8Hg2ZT1VFyYZ",
    s3Bucket:
        "v1.CgvvNk6SSX9n2C_bvmtZHWnp9tZjDUWrr3Uy4fogq5E.YwHH5-dIcLcaba13.W1EsR0cvGZXxzt8eSPzDOQ.stHhQpZzneIxTkU51A",
    gitRenamed:
        "v1.ZfITqE-KyXhNLGJs0eihMhMZyKOQm3Q9RbitF1IZ8Ns.FEW6PwwFYphqRRog.bAzwdAJl-rt9d-iDojmsPQ.IJs5UObRxTjVrOvjnan-VOapoOm8-Ik-G5YW18dxqvh3QtdaqQlyA1jm56RzBd8hKMH4n9tT9PCMRUM",
    oauthRenamed:
        "v1.YaHNz6GuvArVs4XIRuwpQfj7rIOxqDNVa8wNuF1z55s.auFCA8DcqFAQSDo-.cSxHdwzyDF3OTxzG99Vh9Q.iJ2OeCSFubE2pZUFfUUn13K42w",
    s3Renamed:
        "v1.g9qOOQxNxt7gOEoe5nt0pzVm5adhS2GMCU4eEcahJyg.WRaox4eR1uHDYCqh.VBOI_MsAF1AIJnu_fqRZyQ.voUYk2-5g5-CGfITZDWBOX9zwA",
    monitoringRenamed: "v1.STmLtAfniWxp2Qg9.qCA4LvH0qrvi9_xBz5DtlA.4tHsj_clPcbzBnbjkw",
    columnRenamed:
        "enc:v1:-R2e1x_E1tUFJbqE23j7zA.foUh2sqWBq-UYRZn.UwvNge8B9-sFn4wHlsR9UA.xpEw6KIeit45rNt2wpbpNA",
};

// Node's own error, which the column and monitoring formats let through.
const unauthenticated = "Unsupported state or unable to authenticate data";

// Flips one byte of the given part so it no longer authenticates.
function tamper(envelope: string, part = -1) {
    const parts = envelope.split(".");
    const index = (part + parts.length) % parts.length;
    const bytes = Buffer.from(parts[index] ?? "", "base64url");

    bytes[0] = (bytes[0] ?? 0) ^ 1;
    parts[index] = bytes.toString("base64url");

    return parts.join(".");
}

// Cuts the auth tag, second from the end, to a length GCM would still accept.
function shortTag(envelope: string) {
    const parts = envelope.split(".");
    const tag = Buffer.from(parts.at(-2) ?? "", "base64url");

    parts[parts.length - 2] = tag.subarray(0, 4).toString("base64url");

    return parts.join(".");
}

// The error must say only what it says today: no crypto error or ciphertext attached to it.
function expectFailure(open: () => void, message: string) {
    expect(open).toThrow(new Error(message));
    expect(open).not.toThrow(expect.objectContaining({ cause: expect.anything() }));
}

beforeEach(() => vi.stubEnv("APP_SECRET", secret));

afterEach(() => vi.unstubAllEnvs());

describe("Git credentials", () => {
    const scope = { organizationId: "org-1", connectionId: "connection-1" };
    const credentials = { username: "git", password: "tøken 🔑", knownHosts: "" };

    const message = "Unable to decrypt Git credentials";

    it.each([sealed.git, sealed.gitRenamed])("opens %s", (envelope) => {
        expect(decryptGitCredentials(envelope, scope)).toEqual(credentials);
    });

    it.each([sealed.git, sealed.gitRenamed])("refuses changes to %s", (envelope) => {
        for (const changed of [tamper(envelope), tamper(envelope, -2), shortTag(envelope)])
            expectFailure(() => decryptGitCredentials(changed, scope), message);

        expectFailure(
            () => decryptGitCredentials(envelope, { ...scope, connectionId: "connection-2" }),
            message,
        );
        vi.stubEnv("APP_SECRET", wrongSecret);
        expectFailure(() => decryptGitCredentials(envelope, scope), message);
    });
});

describe("Git OAuth client secrets", () => {
    const scope = {
        organizationId: "org-1",
        id: "provider-1",
        provider: "github",
        serverUrl: "https://github.com",
        clientId: "client-1",
    };

    const message = "Unable to decrypt Git OAuth client secret";

    it.each([sealed.oauth, sealed.oauthRenamed])("opens %s", (envelope) => {
        expect(decryptGitOAuthClientSecret(envelope, scope)).toBe("cliént-secret 🔑");
    });

    it.each([sealed.oauth, sealed.oauthRenamed])("refuses changes to %s", (envelope) => {
        for (const changed of [tamper(envelope), tamper(envelope, -2), shortTag(envelope)])
            expectFailure(() => decryptGitOAuthClientSecret(changed, scope), message);

        expectFailure(
            () => decryptGitOAuthClientSecret(envelope, { ...scope, clientId: "client-2" }),
            message,
        );
        vi.stubEnv("APP_SECRET", wrongSecret);
        expectFailure(() => decryptGitOAuthClientSecret(envelope, scope), message);
    });
});

describe("S3 secrets", () => {
    const owner = { organizationId: "org-1", connectionId: "connection-1" };

    const connection: S3SecretScope = { kind: "connection-credentials", ...owner };
    const message = "Unable to decrypt S3 secret";

    const cases: [string, S3SecretScope, string][] = [
        [sealed.s3Connection, connection, "access:sécret 🔑"],
        [sealed.s3Renamed, connection, "access:sécret 🔑"],
        [sealed.s3ApiToken, { kind: "connection-api-token", ...owner }, "api-token"],
        [
            sealed.s3Bucket,
            { kind: "bucket-credentials", resourceId: "resource-1" },
            "bucket:secret",
        ],
    ];

    it.each(cases)("opens %s", (envelope, scope, plaintext) => {
        expect(decryptS3Secret(envelope, scope)).toBe(plaintext);
    });

    it.each(cases)("refuses changes to %s", (envelope, scope) => {
        for (const changed of [tamper(envelope), tamper(envelope, -2), shortTag(envelope)])
            expectFailure(() => decryptS3Secret(changed, scope), message);

        expectFailure(
            () => decryptS3Secret(envelope, { kind: "bucket-credentials", resourceId: "other" }),
            message,
        );
        vi.stubEnv("APP_SECRET", wrongSecret);
        expectFailure(() => decryptS3Secret(envelope, scope), message);
    });
});

describe("monitoring passwords", () => {
    it.each([sealed.monitoring, sealed.monitoringRenamed])("opens %s", (envelope) => {
        expect(decryptMonitoringPassword(envelope, secret, "cluster-a")).toBe("hünter2 🔑");
    });

    it.each([sealed.monitoring, sealed.monitoringRenamed])("refuses changes to %s", (envelope) => {
        for (const changed of [tamper(envelope), tamper(envelope, -2)])
            expectFailure(
                () => decryptMonitoringPassword(changed, secret, "cluster-a"),
                unauthenticated,
            );

        expectFailure(
            () => decryptMonitoringPassword(envelope, secret, "cluster-b"),
            unauthenticated,
        );
        expectFailure(
            () => decryptMonitoringPassword(envelope, wrongSecret, "cluster-a"),
            unauthenticated,
        );
        expectFailure(
            () => decryptMonitoringPassword(envelope, "short", "cluster-a"),
            "APP_SECRET must contain at least 32 characters.",
        );
        expectFailure(
            () => decryptMonitoringPassword("v1.a.b", secret, "cluster-a"),
            "Invalid monitoring credential envelope.",
        );
    });
});

describe("encrypted columns", () => {
    const cases: [string, string, string, string][] = [
        [sealed.column, "sidecar-token", "stoat", "tökén-123 🔑"],
        [sealed.columnRenamed, "sidecar-token", "stoat", "tökén-123 🔑"],
        [sealed.columnEmpty, "sidecar-token", "stoat", ""],
        [sealed.columnNew, "kubernetes-token", "clowder", "token-456"],
    ];

    it.each(cases)("opens %s", (stored, purpose, label, plaintext) => {
        expect(decryptColumnValue(purpose, stored, label)).toBe(plaintext);
    });

    it.each(cases)("refuses changes to %s", (stored, purpose, label) => {
        expectFailure(
            () => decryptColumnValue(purpose, tamper(stored, -2), label),
            unauthenticated,
        );
        expectFailure(() => decryptColumnValue("other", stored, label), unauthenticated);
        vi.stubEnv("APP_SECRET", wrongSecret);
        expectFailure(() => decryptColumnValue(purpose, stored, label), unauthenticated);
    });

    it("refuses an incomplete envelope", () => {
        expectFailure(
            () => decryptColumnValue("sidecar-token", "enc:v1:a.b"),
            "Stored sidecar-token is not a valid encrypted value.",
        );
    });
});
