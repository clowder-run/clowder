/**
 * API key permission domains, actions, labels, and presets. Client-safe.
 * Stored as JSON in `apikey.permissions`, so never rename existing domain or action keys.
 */
export const apiKeyScopeCatalog = {
    projects: ["read", "write"],
    environments: ["read", "write"],
    resources: ["read", "secrets", "write", "deploy"],
    buckets: ["read", "write", "credentials"],
    sandboxes: ["read", "write", "exec"],
    clusters: ["read", "write"],
    s3_connections: ["read", "write"],
    git_connections: ["read", "write"],
    volumes: ["read", "write"],
    notifications: ["read", "write"],
} as const;

export type ScopeDomain = keyof typeof apiKeyScopeCatalog;

export type ScopeAction<D extends ScopeDomain = ScopeDomain> =
    (typeof apiKeyScopeCatalog)[D][number];

export type ApiKeyPermissions = {
    [D in ScopeDomain]?: ScopeAction<D>[];
};

/**
 * What a member's grants can hold: every API key scope, plus what only a signed-in user can do.
 * Stored as JSON in `member_grants.permissions`, so never rename its keys either.
 */
export const memberScopeCatalog = {
    ...apiKeyScopeCatalog,
    resources: [...apiKeyScopeCatalog.resources, "exec"],
} as const;

export type MemberScopeAction<D extends ScopeDomain = ScopeDomain> =
    (typeof memberScopeCatalog)[D][number];

export type MemberPermissions = {
    [D in ScopeDomain]?: readonly MemberScopeAction<D>[];
};

export type ApiKeyTargetScope = "all" | "selected";

export const scopeDomains =
    // SAFETY: Object.keys returns the exact keys of this literal.
    Object.keys(apiKeyScopeCatalog) as readonly ScopeDomain[];

export const projectScopeDomains: readonly ScopeDomain[] = [
    "projects",
    "environments",
    "resources",
    "buckets",
    "sandboxes",
];

export const organizationScopeDomains: readonly ScopeDomain[] = [
    "clusters",
    "s3_connections",
    "git_connections",
    "volumes",
    "notifications",
];

export const scopeDomainMeta: Record<
    ScopeDomain,
    { label: string; actions: Partial<Record<ScopeAction, string>> }
> = {
    projects: {
        label: "Projects",
        actions: { read: "Read", write: "Write" },
    },
    environments: {
        label: "Environments",
        actions: { read: "Read", write: "Write" },
    },
    resources: {
        label: "Resources",
        actions: { read: "Read", secrets: "Secrets", write: "Write", deploy: "Deploy" },
    },
    buckets: {
        label: "Buckets",
        actions: { read: "Read", write: "Write", credentials: "Credentials" },
    },
    sandboxes: {
        label: "Sandboxes",
        actions: { read: "Read", write: "Write", exec: "Exec" },
    },
    clusters: {
        label: "Clusters",
        actions: { read: "Read", write: "Write" },
    },
    s3_connections: {
        label: "S3 connections",
        actions: { read: "Read", write: "Write" },
    },
    git_connections: {
        label: "Git connections",
        actions: { read: "Read", write: "Write" },
    },
    volumes: {
        label: "Volumes",
        actions: { read: "Read", write: "Write" },
    },
    notifications: {
        label: "Notifications",
        actions: { read: "Read", write: "Write" },
    },
};

export type ApiKeyPresetId = "full" | "deploy" | "read_only" | "sandboxes" | "custom";

export const apiKeyPresets: readonly {
    id: Exclude<ApiKeyPresetId, "custom">;
    label: string;
    description: string;
    permissions: ApiKeyPermissions | null;
}[] = [
    {
        id: "full",
        label: "Full access",
        description: "All organization and project API permissions.",
        permissions: null,
    },
    {
        id: "deploy",
        label: "CI / Deploy",
        description: "Read projects and environments, edit and deploy resources.",
        permissions: {
            projects: ["read"],
            environments: ["read"],
            resources: ["read", "write", "deploy"],
        },
    },
    {
        id: "read_only",
        label: "Read-only",
        description:
            "Read projects, environments, resources, sandboxes, and clusters without making changes or reading variables' values and bucket credentials.",
        permissions: {
            projects: ["read"],
            environments: ["read"],
            resources: ["read"],
            buckets: ["read"],
            sandboxes: ["read"],
            clusters: ["read"],
            s3_connections: ["read"],
            git_connections: ["read"],
            volumes: ["read"],
            notifications: ["read"],
        },
    },
    {
        id: "sandboxes",
        label: "Sandboxes",
        description: "Manage and execute commands inside sandboxes.",
        permissions: {
            projects: ["read"],
            environments: ["read"],
            sandboxes: ["read", "write", "exec"],
        },
    },
];

/** Canonical, deduplicated permissions record (empty arrays omitted). Returns null for full access. */
export function normalizePermissions(
    permissions: ApiKeyPermissions | null | undefined,
): ApiKeyPermissions | null {
    if (permissions === null || permissions === undefined) return null;

    const normalized: Record<string, string[]> = {};

    for (const domain of scopeDomains) {
        const raw = permissions[domain];

        if (!raw?.length) continue;

        const allowed: readonly string[] = apiKeyScopeCatalog[domain];
        const valid = [...new Set(raw.filter((action) => allowed.includes(action)))];

        if (valid.length) normalized[domain] = valid;
    }

    // SAFETY: every key is a ScopeDomain and every entry was filtered against apiKeyScopeCatalog[domain].
    return normalized as ApiKeyPermissions;
}

/** Counts individual granted scopes, or returns null for full-access keys. */
export function countScopes(permissions: ApiKeyPermissions | null): number | null {
    if (permissions === null) return null;

    let count = 0;

    for (const domain of scopeDomains) count += permissions[domain]?.length ?? 0;

    return count;
}

/** Matches normalized permissions back to one of the named presets, or `"custom"`. */
export function detectPreset(permissions: ApiKeyPermissions | null): ApiKeyPresetId {
    if (permissions === null) return "full";

    const target = normalizePermissions(permissions);

    for (const preset of apiKeyPresets) {
        if (preset.permissions === null) continue;

        const candidate = normalizePermissions(preset.permissions);

        if (permissionsEqual(target, candidate)) return preset.id;
    }

    return "custom";
}

function permissionsEqual(a: ApiKeyPermissions | null, b: ApiKeyPermissions | null): boolean {
    if (a === null || b === null) return a === b;

    for (const domain of scopeDomains) {
        const listA: readonly string[] = a[domain] ?? [];
        const listB: readonly string[] = b[domain] ?? [];

        if (listA.length !== listB.length) return false;

        if (listA.some((item) => !listB.includes(item))) return false;
    }

    return true;
}

/** Parses `apikey.permissions` JSON safely; null means legacy full-access key. */
export function parseApiKeyPermissions(raw: string | null): ApiKeyPermissions | null {
    if (raw === null) return null;

    let parsed: Record<string, readonly string[]>;

    try {
        // SAFETY: validated key-by-key against apiKeyScopeCatalog below.
        parsed = JSON.parse(raw) as Record<string, readonly string[]>;
    } catch {
        return {};
    }

    if (!parsed || Array.isArray(parsed)) return {};

    const normalized: Record<string, string[]> = {};

    for (const domain of scopeDomains) {
        const value = parsed[domain];

        if (!Array.isArray(value)) continue;

        const allowed: readonly string[] = apiKeyScopeCatalog[domain];
        const valid = [...new Set(value.filter((item) => allowed.includes(item)))];

        if (valid.length) normalized[domain] = valid;
    }

    // SAFETY: keys and values are verified against apiKeyScopeCatalog.
    return normalized as ApiKeyPermissions;
}
