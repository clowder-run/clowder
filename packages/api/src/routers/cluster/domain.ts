import { ORPCError } from "@orpc/server";
import { UcApiError, unwrap, type UcClient } from "@clowder/uncloud";
import { isClusterDomain } from "@clowder/uncloud/ingress";
import * as v from "valibot";
import { audit } from "../../audit";
import { organizationProcedure, uncloudMiddleware } from "../..";
import { scope } from "../../scopes";

const clusterId = v.pipe(v.string(), v.uuid());

const domainName = v.pipe(
    v.string(),
    v.trim(),
    v.toLowerCase(),
    v.transform((name) => name.replace(/\.$/u, "")),
    v.check(isClusterDomain, "Enter a domain such as apps.example.com."),
);

// Releasing a uncld.dev domain is permanent: Uncloud DNS can't give the name back yet.
const release = v.optional(v.boolean(), false);

type Domain = { domain: string; reserved: boolean };

/** The cluster's domain, or null when it has none. */
function currentDomain(uc: UcClient, signal?: AbortSignal) {
    return unwrap(uc.GET("/api/v1/cluster/domain", { signal })).catch((error: Error) => {
        if (error instanceof UcApiError && error.status === 404) return null;

        throw error;
    });
}

// Uncloud's own reasons, such as an invalid name, are worth showing as they are.
function sidecarRequest<T>(request: Promise<{ data?: T; error?: unknown; response: Response }>) {
    return unwrap(request).catch((error: Error) => {
        if (
            error instanceof UcApiError &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 401 &&
            error.status !== 403
        )
            throw new ORPCError("BAD_REQUEST", { message: error.message });

        throw error;
    });
}

async function clearDomain(uc: UcClient, current: Domain, confirmed: boolean) {
    if (current.reserved && !confirmed)
        throw new ORPCError("CONFLICT", {
            message: `Confirm releasing ${current.domain}, which can't be reserved again.`,
        });

    await sidecarRequest(uc.DELETE("/api/v1/cluster/domain"));
}

export const domainRouter = {
    getDomain: organizationProcedure
        .meta(scope("clusters", "read"))
        .input(v.object({ clusterId }))
        .use(uncloudMiddleware)
        .handler(async ({ context: { uc }, signal }) => {
            const current = await currentDomain(uc, signal);

            return {
                domain: current?.domain ?? null,
                // Reserved in Uncloud DNS, which keeps its records up to date.
                reserved: current?.reserved ?? false,
                // shortcut: always true since roles were removed; drop it once the cluster cards stop reading it.
                canManage: true,
            };
        }),

    // Uncloud keeps one domain, so a different one replaces it.
    setDomain: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.set_domain", "cluster", ["domain"]))
        .input(v.object({ clusterId, domain: domainName, release }))
        .use(uncloudMiddleware)
        .handler(async ({ context: { uc }, input }) => {
            const current = await currentDomain(uc);

            if (current?.domain === input.domain) return;

            if (current) await clearDomain(uc, current, input.release);

            await sidecarRequest(
                uc.PUT("/api/v1/cluster/domain", { body: { name: input.domain } }),
            );
        }),

    clearDomain: organizationProcedure
        .meta(scope("clusters", "write"))
        .meta(audit("cluster.clear_domain", "cluster"))
        .input(v.object({ clusterId, release }))
        .use(uncloudMiddleware)
        .handler(async ({ context: { uc }, input }) => {
            const current = await currentDomain(uc);

            if (current) await clearDomain(uc, current, input.release);
        }),
};
