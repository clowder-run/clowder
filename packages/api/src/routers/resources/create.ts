import { ORPCError } from "@orpc/server";
import {
    clusters,
    kubernetesClusters,
    projects,
    resourceGroups,
    resources,
} from "@clowder/db/schema/index";
import { formatEnvValue } from "@clowder/config/env-lines";
import { resourceSlug } from "@clowder/db/slug";
import { unwrap } from "@clowder/uncloud";
import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { audit } from "../../audit";
import { capabilityMissing, organizationProcedure, uncloudClient } from "../..";
import { assertEnvironmentAccess, assertWrittenReferencesAllowed, scope } from "../../scopes";
import { assertNothingHidden, hideFileError } from "../../secrets";
import { referenceEnv } from "@clowder/workflows/references";
import { moveComposeEnvironment } from "@clowder/uncloud/compose-ports";
import {
    expandSecrets,
    fillVariables,
    linkCompanions,
    seedManifestEnv,
    summarizeVersion,
    templates,
} from "../../templates";
import { gitSourceInput, loadGitSource, validateCompose } from "./git";
import { gitText } from "../connections";
import { fetchDockerHubLogo, searchDockerHub } from "../../docker-hub";
import { validateManifests } from "../../resources/deployment";
import { environmentIdInput, projectEnvironment } from "../../environments";
import { templateMatcher } from "../../project-graph";

export const resourceCreateRouter = {
    createResource: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.create", "resource", ["type"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                environmentId: environmentIdInput,
                name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100)),
                description: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
                type: v.optional(v.picklist(["compose", "manifests"]), "compose"),
                git: v.optional(gitSourceInput),
                /** A starting Compose draft, e.g. one service running a Docker image. */
                compose: v.optional(gitText),
                /** Starting Kubernetes manifests, for a `manifests` resource. */
                manifests: v.optional(gitText),
                /** A Docker image whose Docker Hub logo, if any, becomes the icon. */
                logoImage: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(512))),
                template: v.optional(
                    v.object({
                        appId: v.string(),
                        version: v.string(),
                        variables: v.optional(
                            v.record(
                                v.string(),
                                v.pipe(
                                    v.string(),
                                    v.trim(),
                                    v.regex(/^[^\r\n]*$/u, "Variables must be a single line."),
                                    v.check(
                                        (value) => !["'", '"', "`"].every((q) => value.includes(q)),
                                        "Variables can't mix all three quote characters.",
                                    ),
                                    v.maxLength(4096),
                                ),
                            ),
                            {},
                        ),
                    }),
                ),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const template = templates.find((t) => t.appId === input.template?.appId);
            const version = input.template && template?.versions[input.template.version];

            if (input.template && !version) {
                throw new ORPCError("NOT_FOUND", { message: "Template not found." });
            }

            const missing = version
                ? summarizeVersion(version).required.filter(
                      (key) => !input.template?.variables[key],
                  )
                : [];

            if (missing.length > 0) {
                throw new ORPCError("BAD_REQUEST", {
                    message: `Set the required variables: ${missing.join(", ")}.`,
                });
            }

            if (
                [input.template, input.git, input.compose, input.manifests !== undefined].filter(
                    Boolean,
                ).length > 1
            ) {
                throw new ORPCError("BAD_REQUEST", {
                    message: "Choose one of a template, a Git source, a Compose file or manifests.",
                });
            }

            if (input.compose) validateCompose(input.compose);

            const [project] = await db
                .select({
                    id: projects.id,
                    clusterId: projects.clusterId,
                    kind: clusters.kind,
                    sidecarUrl: clusters.sidecarUrl,
                    sidecarToken: clusters.sidecarToken,
                    sidecarCertificate: clusters.sidecarCertificate,
                    capabilities: kubernetesClusters.capabilities,
                })
                .from(projects)
                .innerJoin(clusters, eq(projects.clusterId, clusters.id))
                .leftJoin(kubernetesClusters, eq(kubernetesClusters.clusterId, clusters.id))
                .where(
                    and(
                        eq(projects.id, input.projectId),
                        sql`${projects.isInternal} is not true`,
                        eq(clusters.organizationId, organizationId),
                    ),
                )
                .limit(1);

            if (!project) {
                throw new ORPCError("NOT_FOUND", { message: "Project not found." });
            }

            // Kubernetes clusters run manifests, and only they do.
            const kubernetes = project.kind === "kubernetes";
            const type = kubernetes ? "manifests" : input.type;

            if (!kubernetes && input.type === "manifests")
                throw new ORPCError("BAD_REQUEST", {
                    message: "Manifests resources need a Kubernetes cluster.",
                });

            if (kubernetes && input.compose)
                throw new ORPCError("BAD_REQUEST", {
                    message: "Resources on Kubernetes clusters are manifests, not Compose.",
                });

            if (kubernetes && template && version) {
                // Companions would need their own `k8s.yaml`; no template ships one yet.
                if (!version.k8s || Object.keys(version.companions).length > 0)
                    throw new ORPCError("BAD_REQUEST", {
                        message: `${template.name} ${input.template?.version} doesn't run on Kubernetes.`,
                    });

                // Databases keep their data on volumes their StatefulSet claims.
                if (template.type === "database")
                    capabilityMissing(project.capabilities, "volumes");
            }

            if (input.manifests !== undefined) {
                if (type !== "manifests")
                    throw new ORPCError("BAD_REQUEST", {
                        message: "Only manifests resources take manifests.",
                    });

                validateManifests(input.manifests);
            }

            // Kubernetes clusters have no reserved domain; their templates never ask for one.
            const domain =
                version &&
                !kubernetes &&
                /\{\{\s*DNS\s*\}\}/iu.test(
                    [version, ...Object.values(version.companions)]
                        .map(({ compose, env }) => compose + env)
                        .join(),
                )
                    ? await unwrap(uncloudClient(project).GET("/api/v1/cluster/domain")).then(
                          ({ domain }) => domain,
                          () => {
                              throw new ORPCError("BAD_REQUEST", {
                                  message:
                                      "This template needs the cluster's reserved domain, which is unavailable.",
                              });
                          },
                      )
                    : undefined;

            const description = input.description?.trim() ? input.description.trim() : null;
            const environmentId = await projectEnvironment(db, project.id, input.environmentId);
            assertEnvironmentAccess(access, project.id, environmentId);

            const place = { projectId: project.id, environmentId };
            assertNothingHidden(access, place, input.compose ?? input.manifests ?? "");

            const loadedGit = input.git
                ? await loadGitSource(db, organizationId, input.git, kubernetes, project.id).catch(
                      (error) => {
                          throw hideFileError(access, place, error);
                      },
                  )
                : null;

            const source = loadedGit ?? {};

            const pasted = input.compose ? moveComposeEnvironment(input.compose, "") : undefined;

            await assertWrittenReferencesAllowed(
                db,
                access,
                project.id,
                Object.values(input.template?.variables ?? {})
                    .map((value, index) => `R${index}=${formatEnvValue(value)}`)
                    .join("\n"),
            );

            if (pasted?.env)
                await assertWrittenReferencesAllowed(db, access, project.id, pasted.env);

            if (input.manifests !== undefined)
                await assertWrittenReferencesAllowed(
                    db,
                    access,
                    project.id,
                    referenceEnv({ type: "manifests", settings: null }, input.manifests),
                );

            if (kubernetes && loadedGit?.draftSpec)
                await assertWrittenReferencesAllowed(
                    db,
                    access,
                    project.id,
                    referenceEnv({ type: "manifests", settings: null }, loadedGit.draftSpec),
                );

            const icon =
                !template && input.logoImage ? await fetchDockerHubLogo(input.logoImage) : null;

            const appId = randomUUID();

            // Ids first, so the app and its companions can reference each other: `{{ key.NAME }}`
            // is a companion's variable, `{{ app.NAME }}` the app's.
            const linkedIds = Object.fromEntries([
                ...Object.keys(template?.resources ?? {}).map((key) => [key, randomUUID()]),
                ["app", appId],
            ]);

            const templateFor = templateMatcher(templates);

            const companions = Object.entries(template?.resources ?? {}).flatMap(
                ([key, { name, engine }]) => {
                    const files = version?.companions[key];
                    const id = linkedIds[key];

                    return files && id
                        ? [
                              {
                                  id,
                                  name: `${input.name.trim()} ${name}`.slice(0, 100),
                                  slug: resourceSlug(`${input.name} ${name}`),
                                  type: engine ? ("database" as const) : ("compose" as const),
                                  // A database companion wears the bundled template's logo for its engine,
                                  // any other the app's, unless the canvas knows its image (Meilisearch).
                                  icon: engine
                                      ? (templates.find(
                                            (entry) =>
                                                entry.type === "database" &&
                                                entry.engine === engine,
                                        )?.logo ?? null)
                                      : summarizeVersion(files).services.some(({ image }) =>
                                              templateFor(image),
                                          )
                                        ? null
                                        : (template?.logo ?? null),
                                  projectId: project.id,
                                  environmentId,
                                  draftSpec: expandSecrets(files.compose, domain),
                                  settings: {
                                      ...(engine && { engine }),
                                      prefixNames: true,
                                      env: fillVariables(
                                          linkCompanions(
                                              expandSecrets(files.env, domain),
                                              linkedIds,
                                          ),
                                          input.template?.variables ?? {},
                                      ),
                                  },
                              },
                          ]
                        : [];
                },
            );

            const rows: (typeof resources.$inferInsert)[] = [
                {
                    ...source,
                    ...(pasted && {
                        draftSpec: pasted.compose,
                        settings: { env: pasted.env },
                    }),
                    ...(input.manifests !== undefined && { draftSpec: input.manifests }),
                    id: appId,
                    name: input.name.trim(),
                    slug: resourceSlug(input.name),
                    description,
                    icon,
                    type: template && !kubernetes ? template.type : type,
                    projectId: project.id,
                    environmentId,
                    ...(template &&
                        version?.k8s &&
                        kubernetes && {
                            icon: template.logo,
                            // `.env` values fill the container env entries left empty.
                            draftSpec: seedManifestEnv(
                                expandSecrets(version.k8s),
                                expandSecrets(version.env),
                                input.template?.variables ?? {},
                            ),
                            ...(template.type === "database" && {
                                settings: { engine: template.engine },
                            }),
                        }),
                    ...(template &&
                        version &&
                        !kubernetes && {
                            icon: template.logo,
                            draftSpec: expandSecrets(version.compose, domain),
                            settings: {
                                ...(template.type === "database" && {
                                    engine: template.engine,
                                }),
                                prefixNames: true,
                                env: fillVariables(
                                    linkCompanions(expandSecrets(version.env, domain), linkedIds),
                                    input.template?.variables ?? {},
                                ),
                            },
                        }),
                },
                ...companions,
            ];

            // A template with companions starts out in one group, drawn around them on the canvas.
            const groupId = companions.length ? randomUUID() : null;
            const now = Date.now();

            const created = await db.transaction(async (tx) => {
                if (groupId)
                    await tx.insert(resourceGroups).values({
                        id: groupId,
                        projectId: project.id,
                        environmentId,
                        name: input.name.trim(),
                        icon: template?.logo ?? null,
                    });

                return tx
                    .insert(resources)
                    .values(
                        // Resources deploy in creation order, and the app creates the volumes its
                        // companions share, so it comes first.
                        rows.map((row, index) => ({
                            ...row,
                            groupId,
                            createdAt: new Date(now + index),
                        })),
                    )
                    .returning();
            });

            return created[0];
        }),

    // The browser can't reach Docker Hub's search (no CORS), so the server asks for it.
    searchDockerImages: organizationProcedure
        .meta(scope("resources", "read"))
        .input(v.object({ query: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(255)) }))
        .handler(({ input }) => searchDockerHub(input.query, 8)),

    listTemplates: organizationProcedure
        .meta(scope("resources", "read"))
        .handler(() => (templateList ??= listTemplates())),
};

function listTemplates() {
    return templates.map(({ versions, ...template }) => ({
        ...template,
        versions: Object.entries(versions)
            .map(([version, files]) => ({
                version,
                ...summarizeVersion(files),
                // Kubernetes clusters run only versions with a `k8s.yaml` and no companions.
                kubernetes: Boolean(files.k8s) && Object.keys(files.companions).length === 0,
            }))
            // Integer-like keys ("18") lose insertion order, so sort newest first here,
            // after the manifest's default; the app offers the first one.
            .toSorted(
                (a, b) =>
                    Number(b.version === template.defaultVersion) -
                        Number(a.version === template.defaultVersion) ||
                    b.version.localeCompare(a.version, undefined, { numeric: true }),
            ),
    }));
}

// Bundled at build time, so summarized once.
let templateList: ReturnType<typeof listTemplates> | undefined;
