import { S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { isBlockedAddress } from "@clowder/config/blocked-address";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { lookup } from "node:dns";
import { Agent } from "node:https";
import { isIP } from "node:net";

export type S3Credentials = { accessKey: string; secretKey: string };

// A provider's view of how much a bucket holds, as of `measuredAt`.
export type S3BucketUsage = { size: number; objects: number; measuredAt: Date };

// Everything needed to talk S3 to one provider account.
export type S3Target = {
    endpoint: string;
    region: string;
    forcePathStyle: boolean;
    credentials: S3Credentials;
};

export function normalizeS3Endpoint(value: string) {
    const url = new URL(value);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");

    if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/" ||
        (isIP(hostname) && isBlockedAddress(hostname))
    ) {
        throw new Error(
            "Use an HTTPS endpoint without a bucket path, credentials, query, or fragment.",
        );
    }

    return url.origin;
}

// DNS is checked by the socket lookup itself so rebinding cannot bypass the policy.
export function guardedHttpsAgent() {
    return new Agent({
        lookup: (hostname, options, callback) => {
            lookup(hostname, { all: true }, (error, addresses) => {
                if (
                    error ||
                    !addresses.length ||
                    addresses.some(({ address }) => isBlockedAddress(address))
                ) {
                    callback(new Error("S3 endpoint address is not permitted"), [], undefined);

                    return;
                }

                if (options.all) callback(null, addresses);
                else callback(null, addresses[0]!.address, addresses[0]!.family);
            });
        },
    });
}

export function createS3Client(target: S3Target) {
    return new S3Client({
        endpoint: normalizeS3Endpoint(target.endpoint),
        region: target.region,
        forcePathStyle: target.forcePathStyle,
        credentials: {
            accessKeyId: target.credentials.accessKey,
            secretAccessKey: target.credentials.secretKey,
        },
        maxAttempts: 1,
        requestHandler: new NodeHttpHandler({
            connectionTimeout: 5_000,
            requestTimeout: 10_000,
            httpsAgent: guardedHttpsAgent(),
        }),
    });
}

export function s3ErrorCode(error: Error) {
    return error instanceof S3ServiceException ? error.name : null;
}

// Fixed messages only: provider errors can echo request details back.
export function s3ErrorMessage(error: Error) {
    const code = s3ErrorCode(error);

    if (
        code === "AccessDenied" ||
        code === "InvalidAccessKeyId" ||
        code === "SignatureDoesNotMatch"
    )
        return "The credentials do not permit this operation.";

    if (code === "NoSuchBucket") return "The bucket was not found.";

    if (code === "BucketAlreadyExists") return "This bucket name is already taken.";

    if (error.name === "TimeoutError" || error.name === "AbortError")
        return "The S3 endpoint did not respond in time.";

    return "Unable to reach S3. Check the endpoint, credentials, and addressing style.";
}

// Safe to show users: S3 errors map to fixed text, and our own provider errors carry no secrets.
export function s3FailureMessage(error: Error) {
    // Node leaves the message empty when none of a host's addresses can be reached.
    return s3ErrorCode(error) || !error.message
        ? s3ErrorMessage(error)
        : error.message.slice(0, 300);
}
