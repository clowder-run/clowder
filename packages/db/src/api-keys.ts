import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";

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
 * Verifies a raw API key without deleting expired keys, so expired keys stay visible in Settings
 * with an Expired badge until an owner deletes or renews them.
 */
export async function verifyApiKey(db: Database, rawKey: string): Promise<VerifyApiKeyResult> {
    if (!rawKey) return { status: "invalid" };

    const hashed = hashApiKey(rawKey);

    const [row] = await db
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
        .where(eq(apikey.key, hashed))
        .limit(1);

    if (!row || row.enabled === false) return { status: "invalid" };

    const now = new Date();

    if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return { status: "expired" };

    let targets: ApiKeyTargets = { scope: "all" };

    if (row.targetScope === "selected") {
        const [projectRows, environmentRows] = await Promise.all([
            db
                .select({
                    projectId: apiKeyProjects.projectId,
                    allEnvironments: apiKeyProjects.allEnvironments,
                })
                .from(apiKeyProjects)
                .where(eq(apiKeyProjects.apiKeyId, row.id)),
            db
                .select({
                    projectId: apiKeyEnvironments.projectId,
                    environmentId: apiKeyEnvironments.environmentId,
                })
                .from(apiKeyEnvironments)
                .where(eq(apiKeyEnvironments.apiKeyId, row.id)),
        ]);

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
                entry.allEnvironments ? null : (envByProject.get(entry.projectId) ?? new Set()),
            );

        targets = { scope: "selected", projects: projectMap };
    }

    await db.update(apikey).set({ lastRequest: now }).where(eq(apikey.id, row.id));

    return {
        status: "valid",
        apiKey: {
            id: row.id,
            name: row.name,
            organizationId: row.organizationId,
            permissions: parseApiKeyPermissions(row.permissions),
            targets,
        },
    };
}
