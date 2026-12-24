import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, lt, or, type SQL } from "drizzle-orm";

import type { Database } from "./index";
import { apiKeyEnvironments, apiKeyProjects, apikey } from "./schema";
import { parseApiKeyPermissions, type ApiKeyPermissions } from "./api-key-scopes";

export const API_KEY_PREFIX = "clowder_";

/**
 * Matches `@better-auth/api-key`'s SHA-256 base64url (unpadded) key hash so keys created before
 * Clowder managed API keys directly keep verifying without rotation.
 */
export function hashApiKey(rawKey: string): string {
    return createHash("sha256").update(rawKey, "utf8").digest("base64url");
}

/** Generates a new `clowder_`-prefixed key with 384 bits of entropy, its hash, and display prefix. */
export function generateApiKey() {
    const rawKey = `${API_KEY_PREFIX}${randomBytes(48).toString("base64url")}`;

    return {
        rawKey,
        hash: hashApiKey(rawKey),
        start: rawKey.slice(0, API_KEY_PREFIX.length + 4),
    };
}

export type ApiKeyTargets =
    | { scope: "all" }
    | {
          scope: "selected";
          /** Allowed environments per project; null means every environment in that project. */
          projects: ReadonlyMap<string, ReadonlySet<string> | null>;
      };

export type VerifiedApiKey = {
    id: string;
    name: string | null;
    organizationId: string;
    permissions: ApiKeyPermissions | null;
    targets: ApiKeyTargets;
};

export type VerifyApiKeyResult =
    | { status: "valid"; apiKey: VerifiedApiKey }
    | { status: "expired" }
    | { status: "invalid" };

/**
 * Reads an API key's permissions and target tables inside one repeatable-read snapshot so a
 * concurrent edit cannot mix old permissions with new targets (or vice versa).
 */
function readApiKeySnapshot(db: Database, where: SQL): Promise<VerifyApiKeyResult> {
    return db.transaction(
        async (tx) => {
            const [row] = await tx
                .select({
                    id: apikey.id,
                    name: apikey.name,
                    organizationId: apikey.referenceId,
                    enabled: apikey.enabled,
                    expiresAt: apikey.expiresAt,
                    permissions: apikey.permissions,
                    targetScope: apikey.targetScope,
                })
                .from(apikey)
                .where(where)
                .limit(1);

            if (!row || row.enabled === false) return { status: "invalid" as const };

            const now = new Date();

            if (row.expiresAt && row.expiresAt.getTime() <= now.getTime())
                return { status: "expired" as const };

            let targets: ApiKeyTargets = { scope: "all" };

            if (row.targetScope === "selected") {
                const projectRows = await tx
                    .select({
                        projectId: apiKeyProjects.projectId,
                        allEnvironments: apiKeyProjects.allEnvironments,
                    })
                    .from(apiKeyProjects)
                    .where(eq(apiKeyProjects.apiKeyId, row.id));

                const environmentRows = await tx
                    .select({
                        projectId: apiKeyEnvironments.projectId,
                        environmentId: apiKeyEnvironments.environmentId,
                    })
                    .from(apiKeyEnvironments)
                    .where(eq(apiKeyEnvironments.apiKeyId, row.id));

                const envByProject = new Map<string, Set<string>>();

                for (const entry of environmentRows) {
                    let set = envByProject.get(entry.projectId);

                    if (!set) {
                        set = new Set();
                        envByProject.set(entry.projectId, set);
                    }

                    set.add(entry.environmentId);
                }

                const projectMap = new Map<string, ReadonlySet<string> | null>();

                for (const entry of projectRows)
                    projectMap.set(
                        entry.projectId,
                        entry.allEnvironments
                            ? null
                            : (envByProject.get(entry.projectId) ?? new Set()),
                    );

                targets = { scope: "selected", projects: projectMap };
            }

            return {
                status: "valid" as const,
                apiKey: {
                    id: row.id,
                    name: row.name,
                    organizationId: row.organizationId,
                    permissions: parseApiKeyPermissions(row.permissions),
                    targets,
                },
            };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
    );
}

/**
 * Verifies a raw API key without deleting expired keys, so expired keys stay visible in Settings
 * with an Expired badge until an owner deletes or renews them.
 */
export async function verifyApiKey(db: Database, rawKey: string): Promise<VerifyApiKeyResult> {
    if (!rawKey) return { status: "invalid" };

    const result = await readApiKeySnapshot(db, eq(apikey.key, hashApiKey(rawKey)));

    if (result.status !== "valid") return result;

    const now = new Date();

    // To the minute, so parallel requests with one key don't all wait to write its row.
    await db
        .update(apikey)
        .set({ lastRequest: now })
        .where(
            and(
                eq(apikey.id, result.apiKey.id),
                or(
                    isNull(apikey.lastRequest),
                    lt(apikey.lastRequest, new Date(now.getTime() - 60_000)),
                ),
            ),
        );

    return result;
}

/**
 * Reloads an active API key by ID from one consistent snapshot, for long-lived streams that need
 * to re-verify permissions, targets, and expiration after opening.
 */
export async function loadActiveApiKey(
    db: Database,
    apiKeyId: string,
): Promise<VerifiedApiKey | null> {
    const result = await readApiKeySnapshot(db, eq(apikey.id, apiKeyId));

    return result.status === "valid" ? result.apiKey : null;
}
