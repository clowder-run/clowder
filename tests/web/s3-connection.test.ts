import { expect, it } from "vite-plus/test";
import { s3ConnectionInput, s3DraftComplete } from "../../apps/web/src/lib/s3";

const empty = {
    endpoint: "",
    region: "us-east-1",
    forcePathStyle: false,
    bucket: "",
    accountId: "",
    accessKey: "",
    secretKey: "",
    apiToken: "",
};

const filled = {
    ...empty,
    accessKey: "hip_access",
    secretKey: "hip_secret",
    apiToken: "hipc_pat_token",
};

it("accepts only all-empty or all-filled Hippius credential edits", () => {
    expect(s3DraftComplete("hippius", filled, true)).toBe(true);
    expect(s3DraftComplete("hippius", { ...filled, apiToken: "" }, true)).toBe(false);
    expect(s3DraftComplete("hippius", filled, false)).toBe(true);
    expect(s3DraftComplete("hippius", empty, false)).toBe(true);
    expect(s3DraftComplete("hippius", { ...empty, apiToken: "only" }, false)).toBe(false);
});

it("validates optional bucket names on generic S3 connections", () => {
    const base = {
        ...empty,
        endpoint: "https://s3.example.com",
        accessKey: "key",
        secretKey: "secret",
    };

    expect(s3DraftComplete("generic", base, true)).toBe(true);
    expect(s3DraftComplete("generic", { ...base, bucket: "clowder" }, true)).toBe(true);
    expect(s3DraftComplete("generic", { ...base, bucket: "team.uploads" }, true)).toBe(true);
    expect(s3DraftComplete("generic", { ...base, bucket: "team..uploads" }, true)).toBe(false);
    expect(s3DraftComplete("generic", { ...base, bucket: "192.168.1.1" }, true)).toBe(false);
    expect(s3DraftComplete("generic", { ...base, bucket: "Not_Valid!" }, true)).toBe(false);
    expect(s3ConnectionInput("generic", { ...base, bucket: "  clowder  " })).toMatchObject({
        provider: "generic",
        bucket: "clowder",
    });
    expect(s3ConnectionInput("generic", { ...base, bucket: "   " })).toMatchObject({
        provider: "generic",
        bucket: null,
    });
});
