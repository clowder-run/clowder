import { and, asc, eq, gt, sql, type SQL } from "drizzle-orm";
import type { Database } from "./index";
import { resourceDeploymentInputs, resources } from "./schema";
import { encryptVariables } from "./secret-column";

const BATCH = 500;

const isPlain = (env: SQL) => sql`${env} <> '' and ${env} not like 'enc:v1:%'`;

/**
 * Encrypts Variables, and deployments' copies of them, stored before they were encrypted. Safe to
 * run on every start and next to other workers: each is replaced only while it is still the text
 * that was read, so a save in between wins. Counts as an edit in `env_revision`, so someone editing
 * Variables with hidden values meanwhile has to reopen them once.
 */
export async function encryptLegacyVariables(db: Database) {
    // Raw SQL throughout: the columns' own types would decrypt and encrypt what's compared.
    const saved = sql<string>`${resources.settings}->>'env'`;
    const isText = sql`jsonb_typeof(${resources.settings}->'env') = 'string'`;
    const shipped = sql<string>`${resourceDeploymentInputs.env}::text`;
    let last: string | undefined;

    do {
        const rows = await db
            .select({ id: resources.id, env: saved })
            .from(resources)
            .where(and(isText, isPlain(saved), last ? gt(resources.id, last) : undefined))
            .orderBy(asc(resources.id))
            .limit(BATCH);

        for (const { id, env } of rows)
            await db
                .update(resources)
                .set({
                    settings: sql`jsonb_set(${resources.settings}, '{env}', to_jsonb(${encryptVariables(env)}::text))`,
                    updatedAt: sql`${resources.updatedAt}`,
                })
                .where(and(eq(resources.id, id), isText, sql`${saved} = ${env}`));

        last = rows.at(-1)?.id;
    } while (last);

    do {
        const rows = await db
            .select({ id: resourceDeploymentInputs.deploymentId, env: shipped })
            .from(resourceDeploymentInputs)
            .where(
                and(
                    isPlain(shipped),
                    last ? gt(resourceDeploymentInputs.deploymentId, last) : undefined,
                ),
            )
            .orderBy(asc(resourceDeploymentInputs.deploymentId))
            .limit(BATCH);

        for (const { id, env } of rows)
            await db
                .update(resourceDeploymentInputs)
                .set({ env })
                .where(
                    and(eq(resourceDeploymentInputs.deploymentId, id), sql`${shipped} = ${env}`),
                );

        last = rows.at(-1)?.id;
    } while (last);
}
