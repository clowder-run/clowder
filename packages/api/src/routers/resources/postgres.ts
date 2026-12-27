import { ORPCError } from "@orpc/server";
import type { Database } from "@clowder/db";
import { liveDeploymentFirst } from "@clowder/db/deployments";
import {
    deployments,
    projects,
    resourceDeploymentInputs,
    resources,
} from "@clowder/db/schema/index";
import { resourceSlug } from "@clowder/db/slug";
import { unwrap, type UcClient } from "@clowder/uncloud";
import {
    composeServiceVariables,
    composeVariables,
    prefixName,
    resourceComposePrefix,
    resourceEnv,
    serviceVariable,
    type VariableReferences,
} from "@clowder/uncloud/compose";
import { clusterReservedServices, deployedServiceNames } from "@clowder/uncloud/stale-services";
import { parseEnv, parseEnvLines, setEnvVariable } from "@clowder/config/env-lines";
import { VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import {
    referencedResourceIds,
    referenceEnv,
    referenceKeys,
    referenceTargets,
    referenceVariables,
    resolveReferences,
} from "@clowder/workflows/references";
import type { KubernetesClient } from "@clowder/kubernetes/client";
import { manifestDatabase } from "@clowder/kubernetes/databases";
import { podRun, type ExecResult } from "@clowder/kubernetes/exec";
import { namespaceOf } from "../../environment-kind";
import { runningPod, workloadNames } from "@clowder/kubernetes/pods";
import { and, eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import * as v from "valibot";
import { isSeq } from "yaml";

import { audit } from "../../audit";
import {
    capabilityMissing,
    clusterMiddleware,
    organizationProcedure,
    requireAuth,
    resourceMiddleware,
    uncloudMiddleware,
    uncloudOnly,
    type ClusterTarget,
} from "../..";
import {
    assertReferenceTargetsAccessible,
    assertWrittenReferencesAllowed,
    scope,
    type Access,
} from "../../scopes";
import { parseComposeDocument } from "@clowder/uncloud/compose-document";
import { postgresService } from "@clowder/uncloud/compose-ports";
import { databaseEngine } from "../../databases";
import { composeServices } from "../../project-graph";
import { settingsWithEnv } from "../../resources/variables";

type Resource = typeof resources.$inferSelect;

const PGDOG_IMAGE = "ghcr.io/pgdogdev/pgdog";

// PgDog reads only TOML files, so its entrypoint writes them from the pooler's Variables, each
// escaped as a TOML string: a raw `${...}` in TOML would break on a `"` or `\` in a password.
// `$$` keeps `$` from Compose interpolation. Apps log in as `pgdog` with a generated hex password,
// so DATABASE_URL never needs URL encoding; PgDog logs in to Postgres with the database's own.
const pgdogCompose = `services:
    pgdog:
        image: ${PGDOG_IMAGE}:v0.1.61
        restart: unless-stopped
        environment:
            POSTGRES_HOST: \${POSTGRES_HOST}
            POSTGRES_USER: \${POSTGRES_USER}
            POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
            POSTGRES_DB: \${POSTGRES_DB}
            POOLER_PASSWORD: \${POOLER_PASSWORD}
        entrypoint:
            - sh
            - -c
            - |
              toml() {
                  name="$$1" awk 'BEGIN {
                      value = ENVIRON[ENVIRON["name"]]
                      # One character at a time: gsub replacement escapes differ between awks.
                      for (i = 1; i <= length(value); i++) {
                          c = substr(value, i, 1)
                          if (c == "\\\\" || c == "\\"") c = "\\\\" c
                          else if (c == "\\n") c = "\\\\n"
                          else if (c == "\\r") c = "\\\\r"
                          out = out c
                      }
                      printf "\\"%s\\"", out
                  }'
              }
              cat > /pgdog/pgdog.toml <<TOML
              [general]
              host = "0.0.0.0"
              port = 6432

              [[databases]]
              name = "pgdog"
              host = $$(toml POSTGRES_HOST)
              port = 5432
              database_name = $$(toml POSTGRES_DB)
              TOML
              cat > /pgdog/users.toml <<TOML
              [[users]]
              name = "pgdog"
              database = "pgdog"
              password = $$(toml POOLER_PASSWORD)
              server_user = $$(toml POSTGRES_USER)
              server_password = $$(toml POSTGRES_PASSWORD)
              TOML
              exec pgdog
`;

/**
 * The setting that preloads pg_stat_statements next to what `preloaded` (the server's
 * shared_preload_libraries) already loads: images like TimescaleDB preload their own library
 * in postgresql.conf, and a `-c` flag replaces that list instead of adding to it.
 */
export function statementsLibrary(preloaded: string) {
    const libraries = preloaded
        .split(",")
        .map((library) => library.trim())
        .filter((library) => library && library !== "pg_stat_statements");

    return `shared_preload_libraries=${[...libraries, "pg_stat_statements"].join(",")}`;
}

const postgresInput = v.object({
    clusterId: v.pipe(v.string(), v.uuid()),
    projectId: v.pipe(v.string(), v.uuid()),
    resourceId: v.pipe(v.string(), v.uuid()),
});

/** The variables the database container sees: Variables plus its Compose `environment`. */
export async function postgresEnv(
    db: Database,
    clusterId: string,
    resource: Resource,
    compose: string,
    service: string,
    access: Access,
    deployed?: { prefix?: string; env?: string },
): Promise<Record<string, string | undefined>> {
    const { variables, environment } = await postgresVariables(
        db,
        clusterId,
        resource,
        compose,
        service,
        access,
        deployed,
    );

    // Compose `environment` wins over Variables in the container, e.g. `POSTGRES_PASSWORD: ${DB_PASSWORD}`.
    return { ...variables, ...environment };
}

/**
 * The database's credentials as the Config tab shows them: `postgresEnv`, but throwing rather than
 * passing a broken reference's `{{ }}` text along. Exec keeps `postgresEnv`, as it only tries roles.
 */
export async function postgresCredentials(
    db: Database,
    clusterId: string,
    resource: Resource,
    compose: string,
    service: string,
    access: Access,
): Promise<Record<string, string | undefined>> {
    const { variables, environment, error, unresolved } = await postgresVariables(
        db,
        clusterId,
        resource,
        compose,
        service,
        access,
    );

    if (error === undefined) return { ...variables, ...environment };

    // Variables that can't interpolate even without references leave no credentials to show.
    if (!unresolved) throw credentialsError(error);

    refuseUnresolved(unresolved, error);

    return unresolved;
}

const credentialsError = (error: string) =>
    new ORPCError("PRECONDITION_FAILED", {
        message: `The database's credentials can't be resolved: ${error}`,
    });

/** Throws when a credential still holds `{{ }}` text after resolving failed with `error`. */
function refuseUnresolved(env: Record<string, string | undefined>, error: string) {
    const unresolved = ["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"].some(
        (key) => (env[key] ?? "").search(VARIABLE_REFERENCE) !== -1,
    );

    if (unresolved) throw credentialsError(error);
}

/** The resource's Variables and the database service's Compose `environment`, resolved like a deploy. */
async function postgresVariables(
    db: Database,
    clusterId: string,
    resource: Resource,
    compose: string,
    service: string,
    access: Access,
    deployed?: { prefix?: string; env?: string },
): Promise<{
    variables: Record<string, string | undefined>;
    environment: Record<string, string>;
    /** Why resolving failed, leaving the Variables as written. */
    error?: string;
    /** After a failure, the container's env interpolated with references left as `{{ }}` text. */
    unresolved?: Record<string, string>;
}> {
    const envText = deployed?.env ?? resourceEnv(resource);
    const prefix = deployed ? deployed.prefix : resourceComposePrefix(resource);

    const [project] = await db
        .select({ name: projects.name })
        .from(projects)
        .where(eq(projects.id, resource.projectId));

    const interpolate = (references?: VariableReferences) => {
        // `CLOWDER_PROJECT_*` / `CLOWDER_RESOURCE_*` resolve like the deploy does.
        const args = [
            compose,
            envText,
            prefix,
            undefined,
            references,
            {
                projectId: resource.projectId,
                projectName: project?.name ?? "",
                resourceId: resource.id,
                resourceName: resource.name,
            },
        ] as const;

        const variables = composeVariables(...args);

        // Another service failing to interpolate must not drop the resolved Variables.
        try {
            return { variables, environment: composeServiceVariables(...args, service) };
        } catch {
            return { variables, environment: {} };
        }
    };

    try {
        const ids = referencedResourceIds(envText);
        const targets = ids.length > 0 ? await referenceTargets(db, clusterId, ids) : [];
        assertReferenceTargetsAccessible(access, targets, resource.id);

        return interpolate(resolveReferences(envText, targets, undefined, resource.id));
    } catch (error) {
        if (error instanceof ORPCError) throw error;

        let unresolved;

        try {
            const { variables, environment } = interpolate();
            unresolved = { ...variables, ...environment };
        } catch {
            unresolved = undefined;
        }

        return {
            variables: parseEnv(envText),
            environment: {},
            error: error instanceof Error ? error.message : "a reference is broken.",
            unresolved,
        };
    }
}

// psql's unaligned output with control characters as separators, so values may hold newlines.
const FIELD = "\x1f";

const RECORD = "\x1e";

const NULL = "\x1d";

// Runs in the container over the local socket, which the image trusts: no password. `$user` is the
// first role given that exists: the Variable's user, then the prefixed service name deploys gave
// it while they still rewrote environment values that matched a service name.
const pickUser = `db="\${POSTGRES_DB:-\${POSTGRES_USER:-postgres}}"
for user in "$@"; do psql -X -U "$user" -d "$db" -c "" >/dev/null 2>&1 && break; done`;

const psql = `${pickUser}
PGOPTIONS="-c statement_timeout=30000" exec psql -X -q -v ON_ERROR_STOP=1 -A -P footer=on \
-F "$(printf '\\037')" -R "$(printf '\\036')" -P null="$(printf '\\035')" -U "$user" -d "$db"`;

// Renames that old role to the Variable's user ($1) through a temporary superuser, since a session
// can't rename its own role. SCRAM passwords survive a rename; MD5 ones would be cleared.
const renameRole = `${pickUser}
[ "$user" = "$1" ] && exit 0
q() { psql -X -q -v ON_ERROR_STOP=1 -At "$@"; }
scram=$(printf '%s' "SELECT rolpassword LIKE 'SCRAM-SHA-256\\$%' FROM pg_authid WHERE rolname = current_user" | q -U "$user" -d "$db")
[ "$scram" = t ] || { echo "The role's password isn't stored as SCRAM-SHA-256, so renaming it would clear it." >&2; exit 1; }
printf '%s' 'CREATE ROLE clowder_rename SUPERUSER LOGIN' | q -U "$user" -d "$db" || exit 1
printf '%s' 'ALTER ROLE :"old" RENAME TO :"new"' | q -U clowder_rename -d "$db" -v old="$user" -v new="$1"
status=$?
owner="$1"; [ $status -eq 0 ] || owner="$user"
printf '%s' 'DROP ROLE clowder_rename' | q -U "$owner" -d "$db"
exit $status`;

/**
 * The last result in psql's output: each SELECT prints `header␞row␞…␞(N rows)\n`. `-q` leaves out
 * command tags, so output after the last footer is only from statements that return no rows.
 */
export function parsePsqlOutput(stdout: string) {
    // eslint-disable-next-line no-control-regex -- 0x1e is the field separator we give psql.
    const footers = [...stdout.matchAll(/\x1e\((\d+) rows?\)\n/gu)];
    const last = footers.at(-1);

    if (!last || stdout.slice(last.index + last[0].length).trim())
        return { columns: [], rows: [], command: "Done" };

    const count = Number(last[1]);

    const records = stdout
        .slice(0, last.index)
        .split(RECORD)
        .slice(-(count + 1));

    // The header follows whatever an earlier statement printed on the same line run.
    const header = (records[0] ?? "").split("\n").at(-1) ?? "";

    return {
        columns: header.split(FIELD),
        rows: records
            .slice(1)
            .map((record) => record.split(FIELD).map((value) => (value === NULL ? null : value))),
        command: `SELECT ${count}`,
    };
}

/** Runs `script` (with `stdin`) in a deployed PostgreSQL container, passing the roles to try. */
type PostgresExec = (resource: Resource, script: string, stdin: string) => Promise<ExecResult>;

const notDeployed = () =>
    new ORPCError("PRECONDITION_FAILED", { message: "Deploy the database first." });

const notRunning = () =>
    new ORPCError("PRECONDITION_FAILED", { message: "The database isn't running." });

/** In the running container of the deployed Compose service, via the sidecar. */
function uncloudPostgresExec(
    db: Database,
    uc: UcClient,
    clusterId: string,
    access: Access,
): PostgresExec {
    return async (resource, script, stdin) => {
        const [[snapshot], reserved, { others }] = await Promise.all([
            db
                .select({
                    spec: deployments.spec,
                    prefix: resourceDeploymentInputs.prefix,
                    env: resourceDeploymentInputs.env,
                })
                .from(deployments)
                .leftJoin(
                    resourceDeploymentInputs,
                    eq(resourceDeploymentInputs.deploymentId, deployments.id),
                )
                .where(
                    and(
                        eq(deployments.resourceId, resource.id),
                        eq(deployments.name, "DeployResource"),
                        eq(deployments.status, "ready"),
                    ),
                )
                .orderBy(...liveDeploymentFirst)
                .limit(1),
            clusterReservedServices(db, clusterId, resource.id),
            deployedServiceNames(db, clusterId, resource.id),
        ]);

        const spec = snapshot?.spec ?? resource.spec;
        const prefix = snapshot ? (snapshot.prefix ?? undefined) : resourceComposePrefix(resource);

        let service;

        try {
            service = spec ? postgresService(spec) : undefined;
        } catch {
            service = undefined;
        }

        if (!service) throw notDeployed();

        const name = prefixName(service.name, prefix);

        if (reserved.has(name) || others.includes(name)) throw notDeployed();

        // `renameRole` takes the target Variable user as `$1` and tries older roles after it;
        // other scripts try the deployed user first so unsaved Variable edits don't break queries.
        const primary =
            script === renameRole || !snapshot
                ? await postgresEnv(db, clusterId, resource, spec ?? "", service.name, access, {
                      prefix,
                  })
                : await postgresEnv(db, clusterId, resource, spec ?? "", service.name, access, {
                      prefix,
                      env: snapshot.env ?? undefined,
                  });

        // The secondary lookup is best-effort so an unreadable draft or stale snapshot reference
        // never blocks a command whose primary login already resolved.
        const fallback =
            snapshot && snapshot.env !== null
                ? await postgresEnv(db, clusterId, resource, spec ?? "", service.name, access, {
                      prefix,
                      env: script === renameRole ? snapshot.env : undefined,
                  }).catch(() => undefined)
                : undefined;

        const users = [primary.POSTGRES_USER || "postgres"];

        if (fallback) users.push(fallback.POSTGRES_USER || "postgres");

        users.push(name);

        const uniqueUsers = [...new Set(users)];

        const { containers } = await unwrap(
            uc.GET("/api/v1/services/{id}", { params: { path: { id: name } } }),
        );

        const container = containers
            .map(({ container }) => v.parse(containerSchema, container))
            .find(({ State }) => State?.Running);

        if (!container) throw notRunning();

        return unwrap(
            uc.POST("/api/v1/services/{id}/containers/{container}/exec", {
                params: { path: { id: name, container: container.Id } },
                body: {
                    command: ["sh", "-c", script, "sh", ...uniqueUsers],
                    stdin,
                },
                signal: AbortSignal.timeout(60_000),
            }),
        );
    };
}

/** In a running pod of the deployed StatefulSet, via the API server. */
function kubernetesPostgresExec(
    db: Database,
    client: KubernetesClient,
    clusterId: string,
    access: Access,
): PostgresExec {
    return async (resource, script, stdin) => {
        const spec = resource.spec ?? "";
        let database;
        let workloads: string[];

        try {
            database = manifestDatabase(spec);
            workloads = workloadNames(spec);
        } catch {
            throw notDeployed();
        }

        if (!database) throw notDeployed();

        const env = await manifestPostgresEnv(db, clusterId, resource, spec, access);
        const namespace = await namespaceOf(db, resource.environmentId);

        try {
            const pod = await runningPod(client, namespace, resource.id, workloads, database.name);
            const container = pod?.spec.containers[0]?.name;

            if (!pod || !container) throw notRunning();

            return await podRun(
                client,
                namespace,
                pod.metadata.name,
                container,
                ["sh", "-c", script, "sh", env.POSTGRES_USER || "postgres"],
                stdin,
                AbortSignal.timeout(60_000),
            );
        } catch (error) {
            if (error instanceof ORPCError) throw error;

            throw new ORPCError("BAD_GATEWAY", {
                message: error instanceof Error ? error.message : "The API server failed.",
            });
        }
    };
}

/** How PostgreSQL commands reach the cluster's containers; Kubernetes needs the `exec` capability. */
function postgresExec(db: Database, target: ClusterTarget, clusterId: string, access: Access) {
    if ("uc" in target) return uncloudPostgresExec(db, target.uc, clusterId, access);

    capabilityMissing(target.capabilities, "exec");

    return kubernetesPostgresExec(db, target.kubernetes, clusterId, access);
}

/**
 * A manifests database's container env with its references filled in: what apps get from it.
 * Credentials whose references don't resolve throw rather than pass their `{{ }}` text along.
 */
export async function manifestPostgresEnv(
    db: Database,
    clusterId: string,
    resource: Resource,
    spec: string,
    access: Access,
): Promise<Record<string, string | undefined>> {
    const envText = referenceEnv(resource, spec);

    // What `spec` references, since a draft can reference resources the deployed spec doesn't.
    const targets = await referenceTargets(db, clusterId, [
        resource.id,
        ...referencedResourceIds(envText),
    ]);

    assertReferenceTargetsAccessible(access, targets, resource.id);

    const found = targets.find((target) => target.id === resource.id);

    if (!found) return {};

    const target = { ...found, spec };

    try {
        return referenceVariables(
            target,
            undefined,
            resolveReferences(envText, targets, undefined, resource.id),
        );
    } catch (error) {
        let env: Record<string, string>;

        try {
            env = referenceVariables(target);
        } catch {
            return {};
        }

        refuseUnresolved(env, error instanceof Error ? error.message : "a reference is broken.");

        return env;
    }
}

/** Runs `script` in the deployed PostgreSQL container with the roles `$user` may be. */
async function execPostgres(exec: PostgresExec, resource: Resource, script: string, stdin: string) {
    if (databaseEngine(resource) !== "postgresql") throw notDeployed();

    const result = await exec(resource, script, stdin);

    if (result.exitCode !== 0)
        throw new ORPCError("BAD_REQUEST", {
            message:
                result.stderr.replaceAll(/psql:<stdin>:\d+: /gu, "").trim() || "The query failed.",
        });

    return result;
}

/** Runs SQL with psql inside the deployed PostgreSQL container, as the database's own user. */
export async function queryPostgres(exec: PostgresExec, resource: Resource, query: string) {
    const result = await execPostgres(exec, resource, psql, query);

    if (result.truncated)
        throw new ORPCError("BAD_REQUEST", {
            message: "The result is larger than 1 MiB. Add a LIMIT to see part of it.",
        });

    return parsePsqlOutput(result.stdout);
}

const containerSchema = v.object({
    Id: v.string(),
    State: v.optional(v.nullable(v.object({ Running: v.optional(v.boolean()) }))),
});

/** Sets the password Variable to a plain literal, or refuses when it is a reference or interpolation. */
export function replacePostgresPassword(envText: string, password: string) {
    const current = parseEnvLines(envText).find(({ key }) => key === "POSTGRES_PASSWORD");

    if (!current) return { error: "The database has no POSTGRES_PASSWORD variable." };

    if (current.value.includes("{{") || (current.quote !== "'" && current.value.includes("$")))
        return {
            error: "POSTGRES_PASSWORD references another value. Change it in Variables instead.",
        };

    return { env: setEnvVariable(envText, "POSTGRES_PASSWORD", password) };
}

/** Adds pg_stat_statements to the first service's `command`, keeping any arguments it has. */
export function preloadStatements(compose: string, preloaded: string) {
    const library = statementsLibrary(preloaded);
    const document = parseComposeDocument(compose);
    const service = postgresService(compose);

    if (!service) throw new Error("The Compose file has no PostgreSQL service.");
    const path = ["services", service.name, "command"];
    const command = document.getIn(path, true);

    if (command === undefined) {
        document.setIn(path, document.createNode(["postgres", "-c", library]));

        return document.toString();
    }

    // A string command is one argument here, enough to see what it preloads.
    const args = [document.getIn(path)].flat();

    if (args.some((arg) => String(arg).includes("pg_stat_statements"))) return compose;

    if (!isSeq(command) || args.some((arg) => String(arg).includes("shared_preload_libraries")))
        throw new Error(
            `The service sets its own command. Add \`-c ${library}\` to it in Compose.`,
        );

    command.add("-c");
    command.add(library);

    return document.toString();
}

export const resourcePostgresRouter = {
    /** Runs SQL as the database's own user, last statement's rows as text. */
    queryPostgres: organizationProcedure
        // psql's `\!` and `COPY ... PROGRAM` run a shell in the container, so it takes what the
        // terminal does: exec, and a signed-in user, as a full-access API key passes every scope.
        .meta(scope("resources", "exec"))
        .use(requireAuth)
        .input(v.object({ ...postgresInput.entries, query: v.pipe(v.string(), v.minLength(1)) }))
        .use(resourceMiddleware)
        .use(clusterMiddleware)
        .handler(({ context: { access, db, resource, target }, input }) =>
            queryPostgres(postgresExec(db, target, input.clusterId, access), resource, input.query),
        ),

    /** The role the database runs as, which `renamePostgresRole` may have to fix. */
    getPostgresRole: organizationProcedure
        .meta(scope("resources", "write"))
        .input(postgresInput)
        .use(resourceMiddleware)
        .use(uncloudMiddleware)
        .handler(async ({ context: { access, db, resource, uc }, input }) => {
            const { rows } = await queryPostgres(
                uncloudPostgresExec(db, uc, input.clusterId, access),
                resource,
                "SELECT current_user",
            );

            return { role: rows[0]?.[0] ?? null };
        }),

    /**
     * Renames the database's role to its POSTGRES_USER Variable. Deploys used to give template
     * databases the prefixed service name as their user; Variables and references said otherwise.
     */
    renamePostgresRole: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.rename_postgres_role", "resource"))
        .input(postgresInput)
        .use(resourceMiddleware)
        .use(uncloudMiddleware)
        .handler(async ({ context: { access, db, resource, uc }, input }) => {
            await execPostgres(
                uncloudPostgresExec(db, uc, input.clusterId, access),
                resource,
                renameRole,
                "",
            );
        }),

    /** Changes the role's password on the server, then the Variable, rolling back if the server refuses. */
    regeneratePostgresPassword: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.regenerate_password", "resource"))
        .input(postgresInput)
        .use(resourceMiddleware)
        .use(uncloudMiddleware)
        .handler(({ context: { access, db, uc }, input }) =>
            db.transaction(async (tx) => {
                const [resource] = await tx
                    .select()
                    .from(resources)
                    .where(eq(resources.id, input.resourceId))
                    .for("update");

                if (!resource) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                let service;

                try {
                    service = resource.draftSpec ? postgresService(resource.draftSpec) : undefined;
                } catch {
                    service = undefined;
                }

                if (service && resource.draftSpec) {
                    const { variables, environment } = await postgresVariables(
                        db,
                        input.clusterId,
                        resource,
                        resource.draftSpec,
                        service.name,
                        access,
                    );

                    // Rotating the Variable would leave the container on the password Compose sets.
                    if (
                        environment.POSTGRES_PASSWORD !== undefined &&
                        environment.POSTGRES_PASSWORD !== variables.POSTGRES_PASSWORD
                    )
                        throw new ORPCError("PRECONDITION_FAILED", {
                            message:
                                "Compose sets POSTGRES_PASSWORD to another value. Change the password where Compose reads it from.",
                        });
                }

                // Hex needs no quoting in SQL or `.env`.
                const password = randomBytes(16).toString("hex");
                const next = replacePostgresPassword(resourceEnv(resource), password);

                if ("error" in next) throw new ORPCError("BAD_REQUEST", { message: next.error });

                await tx
                    .update(resources)
                    .set({
                        settings: settingsWithEnv(resource, next.env),
                    })
                    .where(eq(resources.id, resource.id));

                // Discard restores Variables from these snapshots; the old password must not come back.
                const snapshots = await tx
                    .select({
                        deploymentId: resourceDeploymentInputs.deploymentId,
                        env: resourceDeploymentInputs.env,
                    })
                    .from(resourceDeploymentInputs)
                    .innerJoin(
                        deployments,
                        eq(deployments.id, resourceDeploymentInputs.deploymentId),
                    )
                    .where(eq(deployments.resourceId, resource.id));

                for (const snapshot of snapshots) {
                    if (snapshot.env === null) continue;

                    const replaced = replacePostgresPassword(snapshot.env, password);

                    if ("env" in replaced)
                        await tx
                            .update(resourceDeploymentInputs)
                            .set({ env: replaced.env })
                            .where(
                                eq(resourceDeploymentInputs.deploymentId, snapshot.deploymentId),
                            );
                }

                const change = () =>
                    queryPostgres(
                        uncloudPostgresExec(db, uc, input.clusterId, access),
                        resource,
                        // Untracked, so pg_stat_statements (shown under Stats) never records the password.
                        `SET pg_stat_statements.track_utility = off; ALTER ROLE CURRENT_USER PASSWORD '${password}'`,
                    );

                // Runs before the new Variable commits, so a refused change keeps the old one.
                await change().catch((error) => {
                    // PostgreSQL refused it, or never got it.
                    if (error instanceof ORPCError) throw error;

                    // The answer got lost, so the server may have the new password already. Setting
                    // it again is harmless, while keeping the old Variable would lose it.
                    return change().catch(() => {
                        throw new ORPCError("BAD_GATEWAY", {
                            message:
                                "The cluster stopped answering, so the database may have a new password that wasn't saved. Regenerate it again once the cluster is reachable.",
                        });
                    });
                });
            }),
        ),

    /** Creates pg_stat_statements once the server preloads it, or stages the preload for the next deploy. */
    enableQueryStatistics: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.enable_query_statistics", "resource"))
        .input(postgresInput)
        .use(resourceMiddleware)
        .use(uncloudMiddleware)
        .handler(async ({ context: { access, db, resource, uc }, input }) => {
            const exec = uncloudPostgresExec(db, uc, input.clusterId, access);

            const preloaded = await queryPostgres(
                exec,
                resource,
                "SHOW shared_preload_libraries",
            ).then(({ rows }) => rows[0]?.[0] ?? "");

            if (preloaded.includes("pg_stat_statements")) {
                await queryPostgres(
                    exec,
                    resource,
                    "CREATE EXTENSION IF NOT EXISTS pg_stat_statements",
                );

                return { pendingDeployment: false };
            }

            if (resource.gitSource)
                throw new ORPCError("BAD_REQUEST", {
                    message: `Add \`-c ${statementsLibrary(preloaded)}\` to the PostgreSQL command in Git.`,
                });

            await db.transaction(async (tx) => {
                const [locked] = await tx
                    .select({ draftSpec: resources.draftSpec, spec: resources.spec })
                    .from(resources)
                    .where(eq(resources.id, resource.id))
                    .for("update");

                const compose = locked?.draftSpec?.trim() ? locked.draftSpec : locked?.spec;

                let draftSpec;

                try {
                    draftSpec = preloadStatements(compose ?? "", preloaded);
                } catch (error) {
                    throw new ORPCError("BAD_REQUEST", {
                        message: error instanceof Error ? error.message : "Compose can't be read.",
                    });
                }

                await tx.update(resources).set({ draftSpec }).where(eq(resources.id, resource.id));
            });

            return { pendingDeployment: true };
        }),

    /** Adds a draft PgDog resource that pools connections to this database through references. */
    addConnectionPooler: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.add_pooler", "resource"))
        .input(postgresInput)
        .use(resourceMiddleware)
        .handler(async ({ context: { access, db, resource }, input }) => {
            // PgDog is a Compose resource, which Kubernetes projects can't hold.
            if (resource.type === "manifests") throw uncloudOnly();

            const [target] = await referenceTargets(db, input.clusterId, [resource.id]);
            let service;

            try {
                service = target ? postgresService(target.draftSpec || target.spec) : undefined;
            } catch {
                service = undefined;
            }

            if (databaseEngine(resource) !== "postgresql" || !target || !service)
                throw new ORPCError("BAD_REQUEST", {
                    message: "Only PostgreSQL databases can be pooled.",
                });

            const keys = referenceKeys(target).map(({ key }) => key);

            if (!keys.includes("POSTGRES_PASSWORD"))
                throw new ORPCError("BAD_REQUEST", {
                    message: "The database has no POSTGRES_PASSWORD variable to connect with.",
                });

            const reference = (key: string, fallback: string) =>
                keys.includes(key) ? `{{ ${resource.id}.${key} }}` : fallback;

            const env = [
                `POSTGRES_HOST={{ ${resource.id}.${serviceVariable(service.name)}_INTERNAL_HOST }}`,
                `POSTGRES_USER=${reference("POSTGRES_USER", "postgres")}`,
                `POSTGRES_PASSWORD=${reference("POSTGRES_PASSWORD", "")}`,
                `POSTGRES_DB=${reference("POSTGRES_DB", reference("POSTGRES_USER", "postgres"))}`,
                `POOLER_PASSWORD=${randomBytes(16).toString("hex")}`,
                // What apps reference to connect through the pooler: {{ PgDog.DATABASE_URL }}.
                "DATABASE_URL=postgresql://pgdog:${POOLER_PASSWORD}@${PGDOG_INTERNAL_HOST}:6432/pgdog",
            ].join("\n");

            // The pooler references the database's credentials, so creating it needs Secrets access.
            await assertWrittenReferencesAllowed(db, access, resource.projectId, env);

            return db.transaction(async (tx) => {
                // Locking the database serializes concurrent adds, so only one passes the duplicate check.
                await tx
                    .select({ id: resources.id })
                    .from(resources)
                    .where(eq(resources.id, resource.id))
                    .for("update");

                const siblings = await tx
                    .select()
                    .from(resources)
                    .where(eq(resources.projectId, resource.projectId));

                const existing = siblings.find((row) => {
                    try {
                        return (
                            referencedResourceIds(resourceEnv(row)).includes(resource.id) &&
                            composeServices(
                                row.draftSpec?.trim() ? row.draftSpec : (row.spec ?? ""),
                            ).some(({ image }) => image?.startsWith(`${PGDOG_IMAGE}:`))
                        );
                    } catch {
                        return false;
                    }
                });

                if (existing)
                    throw new ORPCError("CONFLICT", {
                        message: `"${existing.name}" already pools this database.`,
                    });

                const name = "PgDog";

                const [created] = await tx
                    .insert(resources)
                    .values({
                        id: randomUUID(),
                        name,
                        slug: resourceSlug(name),
                        type: "compose",
                        projectId: resource.projectId,
                        environmentId: resource.environmentId,
                        draftSpec: pgdogCompose,
                        settings: { prefixNames: true, env },
                    })
                    .returning();

                return created!;
            });
        }),
};
