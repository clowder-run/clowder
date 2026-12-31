import { ORPCError } from "@orpc/server";
import { organizationLogins, readableLogins } from "@clowder/db/registry-logins";
import { deployments, resources } from "@clowder/db/schema/index";
import { replaceImage, stagedPulls } from "@clowder/uncloud/compose-images";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import { composeResourceTypes } from "../../databases";
import { environmentIdInput } from "../../environments";
import { imagePulls, liveDeployments, projectCluster, pullCandidate } from "../../image-pulls";
import { imageUpdates } from "../../image-updates";
import { assertEnvironmentAccess, hasScopeIn, scope } from "../../scopes";
import { editableProject, editableResource } from "./access";
import { deployTarget } from "./deploy";

type Resource = typeof resources.$inferSelect;

/** What the next deploy ships. A draft someone emptied is empty, not what's deployed. */
const nextSpec = ({ draftSpec, spec }: Pick<Resource, "draftSpec" | "spec">) =>
    draftSpec ?? spec ?? "";

/** Whether a changed image would stay: a push replaces the Compose file of one that has it in Git. */
const keepsDraft = ({ gitSource }: Pick<Resource, "gitSource">) => !gitSource || gitSource.app;

export const resourceImagesRouter = {
    /**
     * The services of an environment whose image has a newer release: another tag, or a newer image
     * under the same tag. For who may stage it with `updateImage`.
     */
    listImageUpdates: organizationProcedure
        .meta(scope("resources", "read"))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                environmentId: environmentIdInput,
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { projectId, environmentId = projectId } = input;

            assertEnvironmentAccess(access, projectId, environmentId);

            const place = { projectId, environmentId };

            if (!hasScopeIn(access, { domain: "resources", action: "write" }, place)) return [];

            const rows = await db
                .select({
                    id: resources.id,
                    slug: resources.slug,
                    settings: resources.settings,
                    draftPulls: resources.draftPulls,
                    type: resources.type,
                    spec: resources.spec,
                    draftSpec: resources.draftSpec,
                    gitSource: resources.gitSource,
                })
                .from(resources)
                .where(
                    and(
                        sql`${resources.projectId} in (${editableProject(db, organizationId, projectId)})`,
                        eq(resources.environmentId, environmentId),
                        inArray(resources.type, composeResourceTypes),
                        eq(resources.pendingDelete, false),
                        editableResource,
                    ),
                );

            const logins = readableLogins(await organizationLogins(db, organizationId));

            const updates = Promise.all(
                rows
                    .filter(keepsDraft)
                    .map(async (row) =>
                        (await imageUpdates(nextSpec(row), row.type === "database", logins)).map(
                            (update) => ({ kind: "tag" as const, resourceId: row.id, ...update }),
                        ),
                    ),
            );

            // A cluster that doesn't answer still leaves the new tags.
            const pulls =
                rows.length > 0
                    ? Promise.all([
                          projectCluster(db, projectId),
                          liveDeployments(
                              db,
                              rows.map(({ id }) => id),
                          ),
                      ])
                          .then(([uc, live]) =>
                              imagePulls(
                                  uc,
                                  rows.map((row) => pullCandidate(row, live.get(row.id))),
                                  logins,
                              ),
                          )
                          .catch(() => [])
                    : [];

            const pulled = (await pulls).flatMap((found, index) => {
                const row = rows[index]!;
                const staged = stagedPulls(nextSpec(row), row.draftPulls);

                return found.flatMap((pull) =>
                    staged.includes(pull.service)
                        ? []
                        : [{ kind: "pull" as const, resourceId: row.id, ...pull }],
                );
            });

            return [...(await updates).flat(), ...pulled];
        }),

    /**
     * Stages the newer release `listImageUpdates` offered for one service's image: `to` in the draft,
     * or without `to`, pulling `from` again on the next deploy.
     */
    updateImage: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_image", "resource", ["service", "from", "to"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                service: v.pipe(v.string(), v.maxLength(255)),
                from: v.pipe(v.string(), v.maxLength(1024)),
                to: v.optional(v.pipe(v.string(), v.maxLength(1024))),
            }),
        )
        .handler(async ({ context: { access, db, organizationId }, input }) => {
            const { service, from, to } = input;

            const changed = () =>
                new ORPCError("CONFLICT", {
                    message: "The image changed meanwhile. Check it and try again.",
                });

            const [seen] = await deployTarget(db, organizationId, input);

            if (!seen) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

            assertEnvironmentAccess(access, seen.resource.projectId, seen.resource.environmentId);

            // Read before the cluster is asked: a deploy may pull the image meanwhile.
            const live = (await liveDeployments(db, [seen.resource.id])).get(seen.resource.id);

            // Asks the registry, so before the row is locked.
            const logins = readableLogins(await organizationLogins(db, organizationId));

            if (to === undefined) {
                const [pulls = []] = await imagePulls(
                    await projectCluster(db, input.projectId),
                    [{ ...pullCandidate(seen.resource, live), services: [service] }],
                    logins,
                    { fresh: true },
                ).catch((error) => {
                    if (error instanceof ORPCError) throw error;

                    throw new ORPCError("BAD_GATEWAY", {
                        message: "Couldn't check for a newer image. Try again.",
                        cause: error,
                    });
                });

                if (!pulls.some((pull) => pull.from === from))
                    throw new ORPCError("CONFLICT", {
                        message: "It already runs the newest image of its tag.",
                    });
            } else {
                const offered = await imageUpdates(
                    nextSpec(seen.resource),
                    seen.resource.type === "database",
                    logins,
                );

                if (
                    !offered.some(
                        (update) =>
                            update.service === service && update.from === from && update.to === to,
                    )
                )
                    throw changed();
            }

            return db.transaction(async (tx) => {
                const [row] = await deployTarget(tx, organizationId, input).for("update", {
                    of: resources,
                });

                if (!row) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                const { resource } = row;

                assertEnvironmentAccess(access, resource.projectId, resource.environmentId);

                if (to === undefined) {
                    // Edited while the registry was asked.
                    if (nextSpec(resource) !== nextSpec(seen.resource)) throw changed();

                    const [active] = await tx
                        .select({ id: deployments.id })
                        .from(deployments)
                        .where(
                            and(
                                eq(deployments.resourceId, resource.id),
                                inArray(deployments.status, ["queued", "running"]),
                            ),
                        )
                        .limit(1);

                    const now = (await liveDeployments(tx, [resource.id])).get(resource.id);

                    if (active || now?.id !== live?.id)
                        throw new ORPCError("CONFLICT", {
                            message:
                                "This resource was just deployed. Check for a newer image again.",
                        });

                    const others = (resource.draftPulls ?? []).filter(
                        (pull) => pull.service !== service,
                    );

                    await tx
                        .update(resources)
                        .set({ draftPulls: [...others, { service, from }] })
                        .where(eq(resources.id, resource.id));

                    return { id: resource.id };
                }

                const draftSpec = keepsDraft(resource)
                    ? replaceImage(nextSpec(resource), service, from, to)
                    : null;

                if (draftSpec === null) throw changed();

                await tx.update(resources).set({ draftSpec }).where(eq(resources.id, resource.id));

                return { id: resource.id };
            });
        }),
};
