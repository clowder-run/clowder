import type { createAuth } from "@clowder/auth";
import type { Database } from "@clowder/db";
import type { ApiKeyPermissions } from "@clowder/db/api-key-scopes";
import type { ApiKeyTargets } from "@clowder/db/api-keys";

export type ApiKeyContext = {
    id: string;
    name: string | null;
    organizationId: string;
    /** Null or omitted means legacy full-access key. */
    permissions?: ApiKeyPermissions | null;
    /** Omitted means `{ scope: "all" }`. */
    targets?: ApiKeyTargets;
};

export type Context = {
    session: Awaited<ReturnType<ReturnType<typeof createAuth>["api"]["getSession"]>>;
    /** Set when the request authenticated with an organization API key instead of a session. */
    apiKey?: ApiKeyContext | null;
    /** Set when the request presented a valid key whose `expiresAt` has passed. */
    apiKeyExpired?: boolean;
    /**
     * Set when a `publicRouter` route delegates to an internal `appRouter` procedure via `call()`
     * after enforcing its own outer scope, so inner helper calls don't fail on a different scope.
     */
    skipScopeCheck?: boolean;
    /** The client's address, for the audit log. */
    ipAddress?: string;
    db: Database;
};
