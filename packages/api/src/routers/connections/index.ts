import { newestDeploymentFirst } from "@clowder/db/deployments";
import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import {
    clusters,
    deployments,
    environments,
    gitConnections,
    projects,
    resources,
} from "@clowder/db/schema/index";
import { and, asc, count, eq, gte, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure, requireAuth } from "../..";
import { accessFor, allowedEnvironmentColumns, scope, type Access } from "../../scopes";
import { canReadSecrets, HIDDEN_VALUE } from "../../secrets";
import { gitWebhookSecret, gitWebhookUrl } from "../../git/webhook";
import {
    type GitCredentials,
    inspectGitRemote,
    listGitFiles,
    pushGitFile,
    readGitFile,
    reachGitRemote,
    validateGitBranch,
    validateGitUrl,
} from "../../git";
import {
    ensureGitWebhook,
    getGitAccount,
    gitCloneUsername,
    listGitRepositories,
    validateGitServerUrl,
    type AccountInput,
    type GitProvider,
    type GitDiscoveredRepository,
    type GitListedRepository,
} from "../../git/provider";
import { gitOAuthProviderKinds, gitProviders } from "../../git/providers";
import {
    createOrganizationGitOAuthProvider,
    getGitOAuthCallbackUrl,
    getOrganizationGitOAuthProviders,
    getPublicOrganizationGitOAuthProviders,
    GitOAuthError,
    refreshGitOAuthCredentials,
} from "../../git/oauth";
import { decryptGitCredentials, encryptGitCredentials } from "../../git/secrets";

const id = v.pipe(v.string(), v.uuid());

const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100));

const branch = v.pipe(v.string(), v.minLength(1), v.maxLength(255));

const url = v.pipe(v.string(), v.maxLength(4096));

const credentialsInput = v.object({
    username: v.optional(v.pipe(v.string(), v.maxLength(1024))),
    password: v.optional(v.pipe(v.string(), v.maxLength(16384))),
    privateKey: v.optional(v.pipe(v.string(), v.maxLength(32768))),
    knownHosts: v.optional(v.pipe(v.string(), v.maxLength(65536))),
});

const repositoryInput = v.object({
    url,
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
    defaultBranch: branch,
});

const repositoriesInput = v.optional(v.pipe(v.array(repositoryInput), v.maxLength(100)));

const accountInput = {
    provider: v.picklist(gitProviders),
    serverUrl: url,
    credentials: credentialsInput,
    repositories: repositoriesInput,
};

export const gitFilePath = v.pipe(v.string(), v.minLength(1), v.maxLength(4096));

export const gitText = v.pipe(v.string(), v.maxLength(1024 * 1024));

export const gitRevision = v.pipe(v.string(), v.regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));

export const gitMessage = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(1000));

type Connection = typeof gitConnections.$inferSelect;

type Executor = Pick<Database, "select" | "update">;

function publicConnection(connection: Connection) {
    return {
        id: connection.id,
        name: connection.name,
        provider: connection.provider,
        serverUrl: connection.serverUrl,
        authType: connection.authType,
        account: connection.account,
        repositories: connection.repositories,
        hasCredentials: Boolean(connection.encryptedCredentials),
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
    };
}

function knownRepositories(serverUrl: string, repositories: GitDiscoveredRepository[]) {
    const server = new URL(serverUrl);
    const basePath = server.pathname.replace(/\/$/, "");
    const seen = new Set<string>();

    return repositories.map((repository) => {
        const normalized = validateGitUrl(repository.url);
        const remote = new URL(normalized);

        // Credentials are scoped to this server, never sent to arbitrary repository URLs.
        if (
            remote.protocol !== server.protocol ||
            remote.host !== server.host ||
            (basePath && !remote.pathname.startsWith(`${basePath}/`)) ||
            seen.has(normalized)
        ) {
            throw new ORPCError("BAD_REQUEST", {
                message: "Repository URLs must be unique and belong to the configured Git server.",
            });
        }

        seen.add(normalized);

        return {
            ...repository,
            url: normalized,
            defaultBranch: validateGitBranch(repository.defaultBranch),
        };
    });
}

async function verifyAccount(input: {
    provider: GitProvider;
    serverUrl: string;
    credentials: GitCredentials;
    repositories?: GitDiscoveredRepository[];
}) {
    const serverUrl = validateGitServerUrl(input.serverUrl, input.provider);

    if (input.provider === "generic") {
        const repositories = knownRepositories(serverUrl, input.repositories ?? []);
        const first = repositories[0];

        if (!first)
            throw new ORPCError("BAD_REQUEST", {
                message:
                    "Generic Git has no account API. Add at least one known repository URL to test server access.",
            });
        const result = await inspectGitRemote({ url: first.url, credentials: input.credentials });
        first.defaultBranch = result.defaultBranch;

        return {
            serverUrl,
            account: null,
            credentials: input.credentials,
            repositories,
            repositoryCount: repositories.length,
            truncated: false,
        };
    }

    if (
        !input.credentials.password ||
        input.credentials.privateKey ||
        input.credentials.knownHosts
    ) {
        throw new ORPCError("BAD_REQUEST", {
            message: "An account access token is required for this provider.",
        });
    }

    const api = { provider: input.provider, serverUrl, token: input.credentials.password };
    const account = await getGitAccount(api);
    const result = await listGitRepositories(api);

    return {
        serverUrl,
        account,
        repositories: [],
        repositoryCount: result.repositories.length,
        truncated: result.truncated,
        credentials: {
            ...input.credentials,
            username: gitCloneUsername(input.provider, account),
        },
    };
}

// Call within a transaction: the connection lock serializes OAuth refresh-token rotation.
async function accountConnection(
    db: Executor,
    organizationId: string,
    connectionId: string,
    replacement?: GitCredentials,
) {
    const [connection] = await db
        .select()
        .from(gitConnections)
        .where(
            and(
                eq(gitConnections.id, connectionId),
                eq(gitConnections.organizationId, organizationId),
            ),
        )
        .for("update");

    if (!connection) throw new ORPCError("NOT_FOUND", { message: "Git connection not found." });

    let credentials =
        replacement ??
        (connection.encryptedCredentials
            ? decryptGitCredentials(connection.encryptedCredentials, {
                  organizationId,
                  connectionId,
              })
            : {});

    if (replacement === undefined && connection.authType === "oauth") {
        const providers = await getOrganizationGitOAuthProviders(db, organizationId);

        const configured = providers.find(
            (provider) => provider.id === credentials.oauthProviderId,
        );

        if (
            !configured ||
            configured.provider !== connection.provider ||
            configured.serverUrl !== connection.serverUrl
        ) {
            throw new ORPCError("BAD_REQUEST", {
                message:
                    "This OAuth application is no longer configured for this Git server. Reconnect the account.",
            });
        }

        const refreshed = await refreshGitOAuthCredentials(credentials, providers);

        if (refreshed !== credentials) {
            const [updated] = await db
                .update(gitConnections)
                .set({
                    encryptedCredentials: encryptGitCredentials(refreshed, {
                        organizationId,
                        connectionId,
                    }),
                })
                .where(eq(gitConnections.id, connectionId))
                .returning();

            Object.assign(connection, updated);
            credentials = refreshed;
        }
    }

    return { connection, credentials };
}

async function repositoriesFor(
    connection: Connection,
    credentials: GitCredentials,
): Promise<{ repositories: GitListedRepository[]; truncated: boolean }> {
    if (connection.provider === "generic")
        return {
            repositories: knownRepositories(connection.serverUrl, connection.repositories),
            truncated: false,
        };

    if (!credentials.password)
        throw new ORPCError("BAD_REQUEST", {
            message: "Reconnect this account with an access token or OAuth.",
        });

    return listGitRepositories({
        provider: connection.provider,
        serverUrl: connection.serverUrl,
        token: credentials.password,
    });
}

// A server that answers settles a repository in well under a second; one that doesn't takes ten.
const GENERIC_CHECK_MS = 15_000;

/** Asks the server for as little as shows that the saved credentials work. */
async function checkAccount(connection: Connection, credentials: GitCredentials) {
    if (connection.provider === "generic") {
        const deadline = Date.now() + GENERIC_CHECK_MS;
        let failure: unknown;

        // The first repository may have been deleted while the others still deploy.
        for (const { url } of knownRepositories(connection.serverUrl, connection.repositories)) {
            try {
                return await reachGitRemote({ url, credentials });
            } catch (error) {
                failure = error;
            }

            if (Date.now() > deadline) break;
        }

        if (failure) throw failure;

        return;
    }

    if (!credentials.password)
        throw new ORPCError("BAD_REQUEST", { message: "This connection has no credentials." });

    await getGitAccount({
        provider: connection.provider,
        serverUrl: connection.serverUrl,
        token: credentials.password,
    });
}

/** The organization's resources that `access` reaches, previews left out. */
function readableResources(access: Access, organizationId: string) {
    return and(
        eq(clusters.organizationId, organizationId),
        isNull(environments.pullRequest),
        allowedEnvironmentColumns(
            accessFor(access.grants, { domain: "resources", action: "read" }),
            resources.projectId,
            resources.environmentId,
        ),
    );
}

// A public repository is read anonymously, so only HTTPS works: SSH always needs a key.
function publicGitRepository(repositoryUrl: string, branch: string) {
    const url = validateGitUrl(repositoryUrl);

    if (!url.startsWith("https:"))
        throw new ORPCError("BAD_REQUEST", { message: "Public repositories need an HTTPS URL." });

    const credentials: GitCredentials = {};

    return { url, branch: validateGitBranch(branch), credentials };
}

/** A repository through a connection, or a public one when `connectionId` is null. */
export async function getGitConnection(
    db: Database,
    organizationId: string,
    connectionId: string | null,
    repositoryUrl: string,
    requestedBranch: string,
) {
    if (!connectionId) return publicGitRepository(repositoryUrl, requestedBranch);

    // Commit token rotation before downstream network work that may fail.
    const { connection, credentials } = await db.transaction((tx) =>
        accountConnection(tx, organizationId, connectionId),
    );

    const selected = validateGitUrl(repositoryUrl);
    const result = await repositoriesFor(connection, credentials);

    if (!result.repositories.some((repository) => repository.url === selected)) {
        throw new ORPCError("NOT_FOUND", {
            message: result.truncated
                ? "Repository not found in the discovery limit. Narrow this token's repository access."
                : "Repository is not available through this Git account.",
        });
    }

    return { url: selected, branch: validateGitBranch(requestedBranch), credentials };
}

// For background polling of a repository a resource is already bound to. Skips provider
// discovery, which would call the provider API every tick; binding already checked the account.
export async function getBoundGitRepository(
    db: Database,
    organizationId: string,
    connectionId: string | null,
    repositoryUrl: string,
    branch: string,
) {
    if (!connectionId) return publicGitRepository(repositoryUrl, branch);

    const { credentials } = await db.transaction((tx) =>
        accountConnection(tx, organizationId, connectionId),
    );

    return { url: validateGitUrl(repositoryUrl), branch: validateGitBranch(branch), credentials };
}

/** The account to call a connection's forge with, or null when it has no API or token. */
export async function getGitForgeAccount(
    db: Database,
    organizationId: string,
    connectionId: string,
): Promise<AccountInput | null> {
    const { connection, credentials } = await db.transaction((tx) =>
        accountConnection(tx, organizationId, connectionId),
    );

    return connection.provider === "generic" || !credentials.password
        ? null
        : {
              provider: connection.provider,
              serverUrl: connection.serverUrl,
              token: credentials.password,
          };
}

// Best effort, so pushes deploy right away: without APP_URL, a public Clowder, or a token allowed to
// manage hooks, the minutely poll still picks pushes up.
export async function registerGitWebhook(
    db: Database,
    organizationId: string,
    connectionId: string,
    repositoryUrl: string,
    pullRequests = false,
) {
    try {
        const account = await getGitForgeAccount(db, organizationId, connectionId);

        if (!account) return;

        await ensureGitWebhook(
            account,
            repositoryUrl,
            gitWebhookUrl(connectionId),
            gitWebhookSecret(connectionId),
            pullRequests,
        );
    } catch (error) {
        console.warn(`Registering the Git webhook for ${repositoryUrl} failed:`, error);
    }
}

export const connectionsRouter = {
    oauthSetup: organizationProcedure.meta(scope("git_connections", "read")).handler(() => ({
        callbackUrl: getGitOAuthCallbackUrl(),
    })),
    createOAuthProvider: organizationProcedure
        .meta(scope("git_connections", "write"))
        .meta(audit("git_oauth_provider.create", "git_oauth_provider", ["provider"]))
        .use(requireAuth)
        .use(async ({ next }) => {
            try {
                return await next();
            } catch (error) {
                // Input validation errors include the raw input in their cause. Strip that too.
                const code =
                    error instanceof GitOAuthError
                        ? error.code
                        : error instanceof ORPCError && error.code === "BAD_REQUEST"
                          ? "invalid_request"
                          : "configuration";

                let status: "FORBIDDEN" | "BAD_REQUEST" | "INTERNAL_SERVER_ERROR" =
                    "INTERNAL_SERVER_ERROR";

                if (code === "forbidden") status = "FORBIDDEN";

                if (code === "invalid_request") status = "BAD_REQUEST";

                throw new ORPCError(status, {
                    message:
                        code === "invalid_request"
                            ? "Invalid Git OAuth application configuration."
                            : "Unable to save Git OAuth application.",
                });
            }
        })
        .input(
            v.object({
                organizationId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
                name,
                provider: v.picklist(gitOAuthProviderKinds),
                serverUrl: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)),
                clientId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2048)),
                clientSecret: v.pipe(v.string(), v.minLength(1), v.maxLength(8192)),
            }),
        )
        .handler(({ context: { db, organizationId, session }, input }) => {
            const { organizationId: requestedOrganizationId, ...configuration } = input;

            if (requestedOrganizationId !== organizationId) throw new GitOAuthError("forbidden");

            return createOrganizationGitOAuthProvider(
                db,
                { organizationId, userId: session.user.id },
                configuration,
            );
        }),
    list: organizationProcedure
        .meta(scope("git_connections", "read"))
        .handler(async ({ context: { db, organizationId } }) => ({
            organizationId,
            connections: (
                await db
                    .select({
                        connection: gitConnections,
                        // Whatever uses it keeps it from being deleted, so this counts previews
                        // and what the caller can't see too.
                        resources: db.$count(
                            resources,
                            eq(resources.gitConnectionId, gitConnections.id),
                        ),
                    })
                    .from(gitConnections)
                    .where(eq(gitConnections.organizationId, organizationId))
                    .orderBy(asc(gitConnections.name))
            ).map(({ connection, resources }) => ({
                ...publicConnection(connection),
                resources,
            })),
            oauthProviders: await getPublicOrganizationGitOAuthProviders(db, organizationId),
        })),
    testConnection: organizationProcedure
        .meta(scope("git_connections", "read"))
        .input(
            v.union([
                v.object(accountInput),
                v.object({
                    connectionId: id,
                    credentials: v.optional(credentialsInput),
                    repositories: repositoriesInput,
                }),
            ]),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            let result;

            if ("connectionId" in input) {
                const { connection, credentials } = await db.transaction((tx) =>
                    accountConnection(tx, organizationId, input.connectionId, input.credentials),
                );

                result = await verifyAccount({
                    ...connection,
                    credentials,
                    repositories: input.repositories ?? connection.repositories,
                });
            } else result = await verifyAccount(input);

            return {
                account: result.account,
                repositoryCount: result.repositoryCount,
                truncated: result.truncated,
            };
        }),
    create: organizationProcedure
        .meta(scope("git_connections", "write"))
        .meta(audit("git_connection.create", "git_connection", ["provider"]))
        .input(v.object({ name, ...accountInput }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const result = await verifyAccount(input);
            const connectionId = randomUUID();

            const [connection] = await db
                .insert(gitConnections)
                .values({
                    id: connectionId,
                    organizationId,
                    name: input.name,
                    provider: input.provider,
                    serverUrl: result.serverUrl,
                    authType: "token",
                    account: result.account,
                    repositories: result.repositories,
                    encryptedCredentials: Object.values(result.credentials).some(Boolean)
                        ? encryptGitCredentials(result.credentials, {
                              organizationId,
                              connectionId,
                          })
                        : null,
                })
                .returning();

            return publicConnection(connection!);
        }),
    update: organizationProcedure
        .meta(scope("git_connections", "write"))
        .meta(audit("git_connection.update", "git_connection"))
        .input(
            v.object({
                connectionId: id,
                name,
                credentials: v.optional(credentialsInput),
                repositories: repositoriesInput,
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const { connection, credentials } = await db.transaction((tx) =>
                accountConnection(tx, organizationId, input.connectionId, input.credentials),
            );

            const result = await verifyAccount({
                ...connection,
                credentials,
                repositories: input.repositories ?? connection.repositories,
            });

            const [updated] = await db
                .update(gitConnections)
                .set({
                    name: input.name,
                    account: result.account,
                    repositories: result.repositories,
                    authType: input.credentials !== undefined ? "token" : connection.authType,
                    encryptedCredentials: Object.values(result.credentials).some(Boolean)
                        ? encryptGitCredentials(result.credentials, {
                              organizationId,
                              connectionId: connection.id,
                          })
                        : null,
                })
                .where(
                    and(
                        eq(gitConnections.id, connection.id),
                        eq(gitConnections.updatedAt, connection.updatedAt),
                        sql`${gitConnections.encryptedCredentials} is not distinct from ${connection.encryptedCredentials}`,
                    ),
                )
                .returning();

            if (!updated)
                throw new ORPCError("CONFLICT", {
                    message: "This connection changed. Reload before saving.",
                });

            return publicConnection(updated);
        }),
    delete: organizationProcedure
        .meta(scope("git_connections", "write"))
        .meta(audit("git_connection.delete", "git_connection"))
        .input(v.object({ connectionId: id }))
        .handler(async ({ context: { db, organizationId }, input }) =>
            db.transaction(async (tx) => {
                const [connection] = await tx
                    .select({ id: gitConnections.id })
                    .from(gitConnections)
                    .where(
                        and(
                            eq(gitConnections.id, input.connectionId),
                            eq(gitConnections.organizationId, organizationId),
                        ),
                    )
                    .for("update");

                if (!connection)
                    throw new ORPCError("NOT_FOUND", { message: "Git connection not found." });

                const [used] = await tx
                    .select({ id: resources.id })
                    .from(resources)
                    .where(eq(resources.gitConnectionId, connection.id))
                    .limit(1);

                if (used)
                    throw new ORPCError("CONFLICT", {
                        message: "Disconnect its resources from Git before deleting it.",
                    });
                await tx.delete(gitConnections).where(eq(gitConnections.id, connection.id));

                return { success: true };
            }),
        ),
    // A result rather than an error: a token someone revoked is what this is asked for.
    check: organizationProcedure
        .meta(scope("git_connections", "read"))
        .input(v.object({ connectionId: id }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            try {
                const { connection, credentials } = await db.transaction((tx) =>
                    accountConnection(tx, organizationId, input.connectionId),
                );

                await checkAccount(connection, credentials);

                return { status: "works" as const };
            } catch (error) {
                if (error instanceof ORPCError && error.code === "NOT_FOUND") throw error;

                // Renewing an OAuth token fails both when it's refused and when nobody answers.
                const cause =
                    error instanceof GitOAuthError && error.code === "token_exchange_failed"
                        ? error.cause
                        : error;

                // Signing in again fixes these; anything else is the server not answering.
                const refused =
                    cause instanceof GitOAuthError ||
                    (cause instanceof ORPCError && cause.code === "BAD_REQUEST");

                return { status: refused ? ("refused" as const) : ("unreachable" as const) };
            }
        }),
    // What deploys from every connection, with each one's last deployment.
    listResources: organizationProcedure
        .meta(scope("git_connections", "read"))
        .handler(async ({ context: { access, db, organizationId } }) => {
            const rows = await db
                .select({
                    id: resources.id,
                    name: resources.name,
                    type: resources.type,
                    // SAFETY: only resources with a connection are listed.
                    connectionId: sql<string>`${resources.gitConnectionId}`,
                    source: resources.gitSource,
                    projectId: projects.id,
                    projectName: projects.name,
                    environmentId: environments.id,
                    environmentName: environments.name,
                })
                .from(resources)
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .innerJoin(environments, eq(environments.id, resources.environmentId))
                .where(
                    and(
                        readableResources(access, organizationId),
                        isNotNull(resources.gitConnectionId),
                    ),
                )
                .orderBy(asc(resources.name));

            if (!rows.length) return [];

            const latest = await db
                .selectDistinctOn([deployments.resourceId], {
                    id: deployments.id,
                    resourceId: deployments.resourceId,
                    status: deployments.status,
                    error: deployments.error,
                    metadata: deployments.metadata,
                    createdAt: deployments.createdAt,
                })
                .from(deployments)
                .where(
                    and(
                        eq(deployments.name, "DeployResource"),
                        inArray(
                            deployments.resourceId,
                            rows.map((row) => row.id),
                        ),
                    ),
                )
                .orderBy(deployments.resourceId, newestDeploymentFirst);

            const lastDeploys = new Map(latest.map((row) => [row.resourceId, row]));

            return rows.map(({ source, ...row }) => {
                const last = lastDeploys.get(row.id);

                return {
                    ...row,
                    repositoryUrl: source?.repositoryUrl ?? "",
                    branch: source?.branch ?? "",
                    path: source?.path ?? "",
                    autoDeploy: source?.autoDeploy ?? false,
                    lastDeploy: last
                        ? {
                              id: last.id,
                              status: last.status,
                              // It may quote a value.
                              error:
                                  last.error && !canReadSecrets(access, row)
                                      ? HIDDEN_VALUE
                                      : last.error,
                              commit: last.metadata?.commit ?? null,
                              createdAt: last.createdAt,
                          }
                        : null,
                };
            });
        }),
    getActivity: organizationProcedure
        .meta(scope("git_connections", "read"))
        .input(v.object({ connectionId: id }))
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            // As it was deployed: the resource may have moved to another repository since.
            const git = sql`${deployments.metadata}->'git'`;
            const repositoryUrl = sql<string>`${git}->>'repositoryUrl'`;

            // Quarters of an hour, which every time zone's days start on, so the browser can add
            // them up to its own days.
            const at =
                sql`date_bin('15 minutes', ${deployments.createdAt}, timestamptz 'epoch')`.mapWith(
                    deployments.createdAt,
                );

            const deploys = await db
                .select({
                    repositoryUrl,
                    at,
                    count: count(),
                    failed: sql`count(*) filter (where ${deployments.status} = 'failed')`.mapWith(
                        Number,
                    ),
                })
                .from(deployments)
                .innerJoin(resources, eq(resources.id, deployments.resourceId))
                .innerJoin(projects, eq(projects.id, resources.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .innerJoin(environments, eq(environments.id, resources.environmentId))
                .where(
                    and(
                        readableResources(access, organizationId),
                        sql`${git}->>'connectionId' = ${input.connectionId}`,
                        eq(deployments.name, "DeployResource"),
                        ne(deployments.status, "cancelled"),
                        gte(deployments.createdAt, sql`now() - interval '8 days'`),
                    ),
                )
                .groupBy(repositoryUrl, at);

            const [previews] = await db
                .select({ open: count() })
                .from(environments)
                .innerJoin(projects, eq(projects.id, environments.projectId))
                .innerJoin(clusters, eq(clusters.id, projects.clusterId))
                .where(
                    and(
                        eq(clusters.organizationId, organizationId),
                        sql`${environments.pullRequest}->>'connectionId' = ${input.connectionId}`,
                        allowedEnvironmentColumns(
                            accessFor(access.grants, { domain: "environments", action: "read" }),
                            environments.projectId,
                            environments.id,
                        ),
                    ),
                );

            return { deploys, previews: previews?.open ?? 0 };
        }),
    // Paste both into the repository's push webhook so pushes deploy without waiting for a poll.
    webhook: organizationProcedure
        .meta(scope("git_connections", "write"))
        .meta(audit("git_connection.reveal_webhook", "git_connection"))
        .input(v.object({ connectionId: id }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [connection] = await db
                .select({ id: gitConnections.id })
                .from(gitConnections)
                .where(
                    and(
                        eq(gitConnections.id, input.connectionId),
                        eq(gitConnections.organizationId, organizationId),
                    ),
                );

            if (!connection)
                throw new ORPCError("NOT_FOUND", { message: "Git connection not found." });

            return { url: gitWebhookUrl(connection.id), secret: gitWebhookSecret(connection.id) };
        }),
    getRepositories: organizationProcedure
        .meta(scope("git_connections", "read"))
        .input(v.object({ connectionId: id }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const { connection, credentials } = await db.transaction((tx) =>
                accountConnection(tx, organizationId, input.connectionId),
            );

            return repositoriesFor(connection, credentials);
        }),
    listFiles: organizationProcedure
        .meta(scope("git_connections", "read"))
        // A null connection reads a public repository.
        .input(v.object({ connectionId: v.nullable(id), repositoryUrl: url, branch }))
        .handler(async ({ context: { db, organizationId }, input }) =>
            listGitFiles(
                await getGitConnection(
                    db,
                    organizationId,
                    input.connectionId,
                    input.repositoryUrl,
                    input.branch,
                ),
            ),
        ),
    readFile: organizationProcedure
        .meta(scope("git_connections", "read"))
        .input(
            v.object({
                connectionId: v.nullable(id),
                repositoryUrl: url,
                branch,
                path: gitFilePath,
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) =>
            readGitFile(
                await getGitConnection(
                    db,
                    organizationId,
                    input.connectionId,
                    input.repositoryUrl,
                    input.branch,
                ),
                input.path,
            ),
        ),
    pushFile: organizationProcedure
        .meta(scope("git_connections", "write"))
        .meta(audit("git_connection.push_file", "git_connection", ["branch", "path"]))
        .use(requireAuth)
        .input(
            v.object({
                connectionId: id,
                repositoryUrl: url,
                branch,
                path: gitFilePath,
                content: gitText,
                expectedRevision: gitRevision,
                message: gitMessage,
            }),
        )
        .handler(async ({ context: { db, organizationId, session }, input }) =>
            pushGitFile(
                await getGitConnection(
                    db,
                    organizationId,
                    input.connectionId,
                    input.repositoryUrl,
                    input.branch,
                ),
                { ...input, author: { name: session.user.name, email: session.user.email } },
            ),
        ),
};
