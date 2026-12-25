import * as v from "valibot";
import type { S3Credentials } from "../client";

export const hippiusEndpoint = "https://s3.hippius.com";

export const hippiusRegion = "decentralized";

const API = "https://api.hippius.com/api";

const errorBody = v.object({ detail: v.string() });

async function hippiusErrorMessage(response: Response) {
    const { status } = response;

    if (status === 401 || status === 403)
        return "The Hippius API token was rejected or lacks storage access.";

    if (status === 402) return "The Hippius account balance cannot cover this request.";

    const body = v.safeParse(errorBody, await response.json().catch(() => null));

    return body.success
        ? `Hippius refused the request: ${body.output.detail}`
        : `Hippius API request failed with status ${status}.`;
}

async function hippiusRequest(token: string, path: string, init: RequestInit = {}) {
    const response = await fetch(`${API}${path}`, {
        ...init,
        headers: {
            authorization: `Token ${token}`,
            "content-type": "application/json",
            // Some default clients are blocked by Hippius' edge.
            "user-agent": "Clowder",
            ...init.headers,
        },
        signal: init.signal ?? AbortSignal.timeout(10_000),
    });

    // What isn't there counts as deleted, so retries can finish.
    const gone = init.method === "DELETE" && response.status === 404;

    if (!response.ok && !gone) throw new Error(await hippiusErrorMessage(response));

    return response;
}

const verifiedToken = v.object({
    valid: v.boolean(),
    scopes: v.nullable(v.array(v.string())),
});

export async function verifyHippiusApiToken(token: string, signal?: AbortSignal) {
    const response = await hippiusRequest(token, "/auth/verify-token/", { signal });
    const result = v.parse(verifiedToken, await response.json());

    if (!result.valid) throw new Error("The Hippius API token was rejected.");

    if (result.scopes && !result.scopes.includes("storage"))
        throw new Error("The Hippius API token lacks storage access.");
}

// Through the API, not S3: it takes minutes to learn of a bucket made over S3, and makes no key for it until then.
export async function createHippiusBucket(token: string, bucket: string) {
    const response = await hippiusRequest(token, "/objectstore/buckets/", {
        method: "POST",
        body: JSON.stringify({ name: bucket }),
    });

    await response.text();
}

/** Refused while the bucket has files. Also makes the API forget one deleted over S3, whose name it keeps taken. */
export async function deleteHippiusBucket(token: string, bucket: string) {
    const response = await hippiusRequest(
        token,
        `/objectstore/buckets/${encodeURIComponent(bucket)}/`,
        { method: "DELETE" },
    );

    await response.text();
}

const createdToken = v.object({
    id: v.string(),
    accessKeyId: v.string(),
    secret: v.string(),
});

const tokenList = v.array(
    v.object({
        id: v.string(),
        name: v.optional(v.string()),
        status: v.optional(v.string()),
    }),
);

// Revokes every sub-token with this name. Finding none counts as revoked, so retries can finish.
export async function deleteHippiusKey(token: string, name: string) {
    const response = await hippiusRequest(token, "/objectstore/sub-tokens/");
    const tokens = v.parse(tokenList, await response.json());

    for (const subToken of tokens) {
        if (
            subToken.name !== name ||
            subToken.status === "revoked" ||
            subToken.status === "expired"
        )
            continue;

        const response = await hippiusRequest(
            token,
            `/objectstore/sub-tokens/${encodeURIComponent(subToken.id)}/revoke/`,
            { method: "POST" },
        );

        await response.text();
    }
}

// Token names are deterministic, so a retry removes tokens left by a failed attempt first.
export async function createHippiusKey(
    token: string,
    bucket: string,
    name: string,
): Promise<{ keyId: string; credentials: S3Credentials }> {
    await deleteHippiusKey(token, name);

    const response = await hippiusRequest(token, "/objectstore/sub-tokens/", {
        method: "POST",
        body: JSON.stringify({
            name,
            scope_type: "single_bucket",
            bucket_names: [bucket],
            actions: ["read", "write"],
        }),
    });

    const result = v.parse(createdToken, await response.json());

    return {
        keyId: result.id,
        credentials: { accessKey: result.accessKeyId, secretKey: result.secret },
    };
}
