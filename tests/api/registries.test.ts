import * as guarded from "@clowder/s3/guarded-request";
import { createDb } from "@clowder/db";
import { organizationLogins } from "@clowder/db/registry-logins";
import { auditLogs, registryLogins } from "@clowder/db/schema/index";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Context } from "../../packages/api/src/context";
import { listImageTags } from "../../packages/api/src/registry";
import { registriesRouter } from "../../packages/api/src/routers/registries";
import { dropTestDatabase } from "../database";
import { insertUserWithOrganization } from "../users";

const request = vi.spyOn(guarded, "guardedHttpsRequest");

const basic = `Basic ${Buffer.from("robot:s3cret").toString("base64")}`;

/** A registry whose challenge is `challenge` and that only knows `robot`. */
function registry(challenge: string) {
    request.mockImplementation(async (url, _method, headers) => {
        const answer = (status: number, body = {}) => ({
            status,
            headers: status === 401 ? { "www-authenticate": challenge } : {},
            text: JSON.stringify(body),
        });

        if (url.pathname === "/token")
            return headers.Authorization === basic ? answer(200, { token: "t" }) : answer(403);

        const accepted = challenge.startsWith("Basic") ? basic : "Bearer t";

        return headers.Authorization === accepted ? answer(200, { tags: ["1.0"] }) : answer(401);
    });
}

const bearer = 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:a/b:pull"';

describe("registry logins", () => {
    const databaseName = `clowder_registries_${randomUUID().replaceAll("-", "")}`;
    let admin: ReturnType<typeof createDb>;
    let db: ReturnType<typeof createDb>;
    let member: Context;
    let outsider: Context;
    let organizationId: string;

    beforeAll(async () => {
        vi.stubEnv("APP_SECRET", "registries-test-secret-that-is-at-least-32-bytes");
        admin = createDb({ DATABASE_URL: process.env.DATABASE_URL! });
        await admin.$client.query(`CREATE DATABASE "${databaseName}"`);
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${databaseName}`;
        db = createDb({ DATABASE_URL: url.toString() });
        await migrate(db, { migrationsFolder: resolve("packages/db/src/migrations") });

        const context = async (id: string) => {
            const organization = await insertUserWithOrganization(db, id, id, `${id}@example.test`);

            // SAFETY: these procedures read only the session identity and active organization.
            return {
                db,
                session: { user: { id }, session: { activeOrganizationId: organization } },
            } as Context;
        };

        member = await context("registry-member");
        outsider = await context("registry-outsider");
        organizationId = member.session!.session.activeOrganizationId!;
    });

    beforeEach(async () => {
        await db.delete(registryLogins);
        registry(bearer);
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await db.$client.end();
        await dropTestDatabase(admin, databaseName);
        await admin.$client.end();
        request.mockRestore();
    });

    const login = { registry: "ghcr.io", username: "robot", password: "s3cret" };

    it("checks a login, then keeps it encrypted and out of every answer", async () => {
        const saved = await call(
            registriesRouter.save,
            { ...login, registry: " https://GHCR.io/ " },
            { context: member },
        );

        const list = await call(registriesRouter.list, undefined, { context: member });
        expect(list).toMatchObject([{ id: saved.id, registry: "ghcr.io", readable: true }]);
        expect(JSON.stringify([saved, list])).not.toContain("s3cret");
        expect(await organizationLogins(db, organizationId)).toMatchObject([login]);

        const { rows } = await db.$client.query("SELECT password FROM registry_logins");
        expect(rows[0].password).toMatch(/^enc:v1:/u);

        const [entry] = await db.select().from(auditLogs).where(eq(auditLogs.targetId, saved.id));
        expect(entry).toMatchObject({ action: "registry_login.save", targetName: "ghcr.io" });
        expect(await call(registriesRouter.list, undefined, { context: outsider })).toEqual([]);
        await expect(
            call(registriesRouter.remove, { loginId: saved.id }, { context: outsider }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("replaces the login of a registry, whatever Docker Hub is called", async () => {
        registry('Basic realm="hub"');

        const first = await call(
            registriesRouter.save,
            { ...login, registry: "docker.io" },
            { context: member },
        );

        // One that can't be decrypted can still be listed and replaced.
        await db.$client.query("UPDATE registry_logins SET password = 'enc:v1:a.b.c.d'");
        expect(await call(registriesRouter.list, undefined, { context: member })).toMatchObject([
            { registry: "registry-1.docker.io", readable: false },
        ]);

        const second = await call(
            registriesRouter.save,
            { ...login, registry: "index.docker.io" },
            { context: member },
        );

        expect(second.id).toBe(first.id);
        await call(registriesRouter.remove, { loginId: first.id }, { context: member });
        expect(await organizationLogins(db, organizationId)).toEqual([]);
    });

    it.each([bearer, 'Basic realm="registry"'])(
        "refuses a wrong password: %s",
        async (challenge) => {
            registry(challenge);

            await expect(
                call(registriesRouter.save, { ...login, password: "wrong" }, { context: member }),
            ).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: expect.stringMatching(/refused the login/u),
            });
            expect(await organizationLogins(db, organizationId)).toEqual([]);
        },
    );

    it.each(["ghcr", "http://ghcr.io", "ghcr.io/acme", "user:pass@ghcr.io", ""])(
        "refuses %j as a registry",
        async (host) => {
            await expect(
                call(registriesRouter.save, { ...login, registry: host }, { context: member }),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        },
    );

    it("says when the registry didn't check the login", async () => {
        request.mockImplementation(async () => ({ status: 200, headers: {}, text: "{}" }));
        await expect(
            call(registriesRouter.save, login, { context: member }),
        ).resolves.toMatchObject({ checked: false });

        registry(bearer);
        await expect(
            call(registriesRouter.save, login, { context: member }),
        ).resolves.toMatchObject({ checked: true });
    });

    it("keeps a password as it was entered", async () => {
        request.mockImplementation(async (url, _method, headers) => ({
            status: headers.Authorization ? 200 : 401,
            headers: { "www-authenticate": `bearer Realm="https://${url.host}/token"` },
            text: JSON.stringify({ token: "t" }),
        }));
        await call(registriesRouter.save, { ...login, password: " s3cret " }, { context: member });
        expect(await organizationLogins(db, organizationId)).toMatchObject([
            { password: " s3cret " },
        ]);
    });

    it("reads the tags of a private repository with its login", async () => {
        await expect(listImageTags("ghcr.io/acme/app")).rejects.toThrow("anonymous token");
        expect(await listImageTags("ghcr.io/acme/app", login)).toEqual(["1.0"]);
    });
});
