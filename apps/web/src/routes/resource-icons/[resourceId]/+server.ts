import { accessFor, canAccessEnvironment } from "@clowder/api/scopes";
import { loadMemberGrants } from "@clowder/db/member-grants";
import { clusters, projects, resourceGroups, resources } from "@clowder/db/schema/index";
import { error, type RequestHandler } from "@sveltejs/kit";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { getDb } from "../../../services";

const DATA_URL = /^data:([\w.+-]+\/[\w.+-]+)(;base64)?,(.*)$/su;

// Uploaded resource and group icons, which listProjectOverviews and observability link instead of
// inlining. The `v` query changes with the icon, so browsers keep each version for good.
export const GET: RequestHandler = async ({ locals, params }) => {
    if (!locals.session) error(401);

    if (!v.is(v.pipe(v.string(), v.uuid()), params.resourceId)) error(404);

    const db = getDb();

    const [resource] = await db
        .select({
            icon: resources.icon,
            projectId: resources.projectId,
            environmentId: resources.environmentId,
            organizationId: clusters.organizationId,
        })
        .from(resources)
        .innerJoin(projects, eq(resources.projectId, projects.id))
        .innerJoin(clusters, eq(projects.clusterId, clusters.id))
        .where(eq(resources.id, params.resourceId))
        .limit(1);

    const [group] = resource
        ? []
        : await db
              .select({
                  icon: resourceGroups.icon,
                  projectId: resourceGroups.projectId,
                  environmentId: resourceGroups.environmentId,
                  organizationId: clusters.organizationId,
              })
              .from(resourceGroups)
              .innerJoin(projects, eq(resourceGroups.projectId, projects.id))
              .innerJoin(clusters, eq(projects.clusterId, clusters.id))
              .where(eq(resourceGroups.id, params.resourceId))
              .limit(1);

    const row = resource ?? group;

    if (!row) error(404);

    const grants = (await loadMemberGrants(db, locals.session.user.id, row.organizationId)) ?? [];

    // The permissions of the lists that link these icons: listProjectOverviews, and listResources.
    const visible = (["projects", "resources"] as const).some((domain) =>
        canAccessEnvironment(
            accessFor(grants, { domain, action: "read" }),
            row.projectId,
            row.environmentId,
        ),
    );

    if (!visible) error(404);

    const match = row.icon ? DATA_URL.exec(row.icon) : null;

    if (!match?.[1] || match[3] === undefined) error(404);

    const [, type, base64, data] = match;

    if (!type.startsWith("image/")) error(404);

    const body = base64 ? Buffer.from(data, "base64") : Buffer.from(decodeURIComponent(data));

    return new Response(body, {
        headers: {
            "content-type": type,
            "cache-control": "private, max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
            // An SVG opened on its own runs as a page on this origin; never let it script.
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
    });
};
