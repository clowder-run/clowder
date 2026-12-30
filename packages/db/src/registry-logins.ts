import { asc, eq, sql } from "drizzle-orm";
import type { Database } from "./index";
import { registryLogins } from "./schema";
import { decryptColumnValue } from "./secret-column";

export type RegistryLogin = {
    id: string;
    registry: string;
    username: string;
    password: string;
    updatedAt: Date;
};

/** An organization's registry logins. One whose password can't be decrypted has `null` for it. */
export async function organizationLogins(
    db: Pick<Database, "select">,
    organizationId: string,
): Promise<(Omit<RegistryLogin, "password"> & { password: string | null })[]> {
    const rows = await db
        .select({
            id: registryLogins.id,
            registry: registryLogins.registry,
            username: registryLogins.username,
            // As stored: decrypting in the column would let one broken login fail all of them.
            stored: sql<string>`${registryLogins.password}`,
            updatedAt: registryLogins.updatedAt,
        })
        .from(registryLogins)
        .where(eq(registryLogins.organizationId, organizationId))
        .orderBy(asc(registryLogins.registry));

    return rows.map(({ stored, ...login }) => {
        try {
            return { ...login, password: decryptColumnValue("registry-login", stored, "clowder") };
        } catch {
            return { ...login, password: null };
        }
    });
}

/** The logins whose password could be decrypted. */
export function readableLogins(logins: Awaited<ReturnType<typeof organizationLogins>>) {
    return logins.flatMap(({ password, ...login }) =>
        password === null ? [] : [{ ...login, password }],
    );
}
