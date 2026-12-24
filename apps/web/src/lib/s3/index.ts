import type { S3ConnectionInput } from "@clowder/s3";
import type { S3ProviderId } from "@clowder/s3/providers";

export type S3ConnectionDraft = {
    endpoint: string;
    region: string;
    forcePathStyle: boolean;
    bucket: string;
    accountId: string;
    accessKey: string;
    secretKey: string;
    apiToken: string;
};

type SavedConnection = Omit<
    S3ConnectionDraft,
    "bucket" | "accountId" | "accessKey" | "secretKey" | "apiToken"
> & { bucket: string | null; accountId: string | null };

/** The form for a new connection, or for a saved one, whose secrets stay on the server. */
export function s3Draft(saved?: SavedConnection | null): S3ConnectionDraft {
    return {
        endpoint: saved?.endpoint ?? "",
        region: saved?.region ?? "us-east-1",
        forcePathStyle: saved?.forcePathStyle ?? false,
        bucket: saved?.bucket ?? "",
        accountId: saved?.accountId ?? "",
        accessKey: "",
        secretKey: "",
        apiToken: "",
    };
}

const existingBucketNamePattern =
    /^(?!\d+\.\d+\.\d+\.\d+$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

export function isValidExistingBucketName(value: string) {
    return value.length >= 3 && value.length <= 63 && existingBucketNamePattern.test(value);
}

/** What a test of a connection as it's saved sends. */
export function savedS3Connection(
    connection: SavedConnection & { id: string; version: number; provider: S3ProviderId },
) {
    return {
        connectionId: connection.id,
        version: connection.version,
        connection: s3ConnectionInput(connection.provider, s3Draft(connection)),
    };
}

// Blank secrets are sent as missing, so a saved connection keeps its stored ones.
export function s3ConnectionInput(
    provider: S3ProviderId,
    draft: S3ConnectionDraft,
): S3ConnectionInput {
    const keys = {
        accessKey: draft.accessKey.trim() || undefined,
        secretKey: draft.secretKey || undefined,
    };

    if (provider === "r2")
        return {
            provider,
            accountId: draft.accountId.trim(),
            apiToken: draft.apiToken || undefined,
        };

    if (provider === "rustfs") return { provider, endpoint: draft.endpoint.trim(), ...keys };

    if (provider === "hippius")
        return {
            provider,
            apiToken: draft.apiToken || undefined,
            ...keys,
        };

    return {
        provider,
        endpoint: draft.endpoint.trim(),
        region: draft.region.trim(),
        forcePathStyle: draft.forcePathStyle,
        bucket: draft.bucket.trim() || null,
        ...keys,
    };
}

export function s3DraftComplete(
    provider: S3ProviderId,
    draft: S3ConnectionDraft,
    requireSecrets: boolean,
) {
    if (provider === "r2")
        return Boolean(draft.accountId.trim() && (!requireSecrets || draft.apiToken));

    if (provider === "hippius") {
        const all = Boolean(draft.apiToken && draft.accessKey.trim() && draft.secretKey);
        const none = Boolean(!draft.apiToken && !draft.accessKey.trim() && !draft.secretKey);

        return all || (!requireSecrets && none);
    }

    const bucket = draft.bucket.trim();

    if (provider === "generic" && bucket && !isValidExistingBucketName(bucket)) return false;

    return Boolean(
        draft.endpoint.trim() &&
        (provider !== "generic" || draft.region.trim()) &&
        (!requireSecrets || (draft.accessKey.trim() && draft.secretKey)),
    );
}

export const s3BucketStatusVariant = {
    ready: "success",
    provisioning: "info",
    deleting: "warning",
    failed: "error",
} as const;

// Saving a connection tests it in a background job; poll until that's done.
export function s3TestPollInterval(lastTestedAt: Date | null) {
    return lastTestedAt ? false : 2_000;
}

// A bucket's status changes in a background job; poll until it settles.
export function bucketJobPollInterval(status: string | undefined) {
    return status === "provisioning" || status === "deleting" ? 2_000 : false;
}
