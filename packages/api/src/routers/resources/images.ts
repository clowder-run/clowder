import { ORPCError } from "@orpc/server";
import { organizationLogins, readableLogins } from "@clowder/db/registry-logins";
import { resources } from "@clowder/db/schema/index";
import { replaceImage } from "@clowder/uncloud/compose-images";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { audit } from "../../audit";
import { organizationProcedure } from "../..";
import { composeResourceTypes } from "../../databases";
import { environmentIdInput } from "../../environments";
import { deploysAsIs, imagePulls, projectCluster, pullCandidate } from "../../image-pulls";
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
     * The services of an environment whose image has a newer release: another tag, for who may change
     * the Compose file, or a newer image under the same tag, for who may deploy.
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

            const [writes, deploys] = (["write", "deploy"] as const).map((action) =>
                hasScopeIn(access, { domain: "resources", action }, place),
            );

            if (!writes && !deploys) return [];

            const rows = await db
                .select({
                    id: resources.id,
                    slug: resources.slug,
                    settings: resources.settings,
                    draftConfigFiles: resources.draftConfigFiles,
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

            const pullable = deploys ? rows.filter(deploysAsIs) : [];

            const updates = Promise.all(
                rows
                    .filter((row) => writes && keepsDraft(row))
                    .map(async (row) =>
                        (await imageUpdates(nextSpec(row), row.type === "database", logins)).map(
                            (update) => ({ kind: "tag" as const, resourceId: row.id, ...update }),
                        ),
                    ),
            );

            // A cluster that doesn't answer still leaves the new tags.
            const pulls =
                pullable.length > 0
                    ? projectCluster(db, projectId)
                          .then((uc) => imagePulls(uc, pullable.map(pullCandidate), logins))
                          .catch(() => [])
                    : [];

            const pulled = (await pulls).flatMap((found, index) =>
                found.map((pull) => ({
                    kind: "pull" as const,
                    resourceId: pullable[index]!.id,
                    ...pull,
                })),
            );

            return [...(await updates).flat(), ...pulled];
        }),

    /** Changes one service's image in the draft to the newer release `listImageUpdates` offered. */
    updateImage: organizationProcedure
        .meta(scope("resources", "write"))
        .meta(audit("resource.update_image", "resource", ["service", "from", "to"]))
        .input(
            v.object({
                projectId: v.pipe(v.string(), v.uuid()),
                resourceId: v.pipe(v.string(), v.uuid()),
                service: v.pipe(v.string(), v.maxLength(255)),
                from: v.pipe(v.string(), v.maxLength(1024)),
                to: v.pipe(v.string(), v.maxLength(1024)),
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

            // Asks the registry, so before the row is locked.
            const offered = await imageUpdates(
                nextSpec(seen.resource),
                seen.resource.type === "database",
                readableLogins(await organizationLogins(db, organizationId)),
            );

            if (
                !offered.some(
                    (update) =>
                        update.service === service && update.from === from && update.to === to,
                )
            )
                throw changed();

            return db.transaction(async (tx) => {
                const [row] = await deployTarget(tx, organizationId, input).for("update", {
                    of: resources,
                });

                if (!row) throw new ORPCError("NOT_FOUND", { message: "Resource not found." });

                const { resource } = row;

                assertEnvironmentAccess(access, resource.projectId, resource.environmentId);

                const draftSpec = keepsDraft(resource)
                    ? replaceImage(nextSpec(resource), service, from, to)
                    : null;

                if (draftSpec === null) throw changed();

                await tx.update(resources).set({ draftSpec }).where(eq(resources.id, resource.id));

                return { id: resource.id };
            });
        }),
};
