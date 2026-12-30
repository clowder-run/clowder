import { DOCKER_HUB, DOCKER_HUB_ALIASES } from "@clowder/config/image-reference";
import { organizationLogins } from "@clowder/db/registry-logins";
import { registryLogins } from "@clowder/db/schema/index";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { audit } from "../audit";
import { organizationProcedure } from "..";
import { checkRegistryLogin } from "../registry";
import { scope } from "../scopes";

/** A registry's host as image references name it, from whatever was pasted. */
const registry = v.pipe(
    v.string(),
    v.trim(),
    v.toLowerCase(),
    v.transform((host) => host.replace(/^https:\/\//u, "").replace(/\/+$/u, "")),
    v.maxLength(255),
    v.regex(
        /^(?=[^/]*[.:])[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/u,
        "Enter the registry's host, like ghcr.io.",
    ),
    v.transform((host) => (DOCKER_HUB_ALIASES.has(host) ? DOCKER_HUB : host)),
);

export const registriesRouter = {
    /** The registries an organization has a login for. Never returns the passwords. */
    list: organizationProcedure
        .meta(scope("clusters", "read", { orgWideOnly: true }))
        .handler(async ({ context: { db, organizationId } }) =>
            (await organizationLogins(db, organizationId)).map(({ password, ...login }) => ({
                ...login,
                // Says that it has to be saved again.
                readable: password !== null,
            })),
        ),
    /** Adds a registry's login or replaces the one it has, once the registry accepted it. */
    save: organizationProcedure
        .meta(scope("clusters", "write", { orgWideOnly: true }))
        .meta(audit("registry_login.save", "registry_login"))
        .input(
            v.object({
                registry,
                // Basic authentication splits at the first colon.
                username: v.pipe(
                    v.string(),
                    v.trim(),
                    v.minLength(1),
                    v.maxLength(255),
                    v.regex(/^[^:\p{Cc}]+$/u, "A username can't hold a colon."),
                ),
                password: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
            }),
        )
        .handler(async ({ context: { db, organizationId }, input }) => {
            const checked = await checkRegistryLogin(input).catch((error) => {
                throw new ORPCError("BAD_REQUEST", {
                    message: error instanceof Error ? error.message : "The registry refused.",
                });
            });

            const { registry, username, password } = input;

            const [saved] = await db
                .insert(registryLogins)
                .values({ id: randomUUID(), organizationId, registry, username, password })
                .onConflictDoUpdate({
                    target: [registryLogins.organizationId, registryLogins.registry],
                    set: { username, password, updatedAt: new Date() },
                })
                // The audit log names a new target after its output's `name`.
                .returning({ id: registryLogins.id, name: registryLogins.registry });

            return { ...saved!, checked };
        }),
    remove: organizationProcedure
        .meta(scope("clusters", "write", { orgWideOnly: true }))
        .meta(audit("registry_login.delete", "registry_login"))
        .input(v.object({ loginId: v.pipe(v.string(), v.uuid()) }))
        .handler(async ({ context: { db, organizationId }, input }) => {
            const [removed] = await db
                .delete(registryLogins)
                .where(
                    and(
                        eq(registryLogins.id, input.loginId),
                        eq(registryLogins.organizationId, organizationId),
                    ),
                )
                .returning({ id: registryLogins.id });

            if (!removed) throw new ORPCError("NOT_FOUND", { message: "Login not found." });

            return removed;
        }),
};
