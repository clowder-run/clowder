import { defineMeta, ORPCError, type AnyProcedure } from "@orpc/server";
import {
    auditTargetNames,
    auditText,
    finishAudit,
    startAudit,
    type AuditEntry,
    type AuditTarget,
} from "@clowder/db/audit";
import type { AuditAction, AuditTargetType } from "@clowder/db/audit-actions";
import * as v from "valibot";

import type { Context } from "./context";

type AuditDetailValue = string | number | boolean;

type AuditDetailSummarizer = <TInput>(rawInput: TInput) => Record<string, AuditDetailValue> | null;

type AuditMeta = {
    action: AuditAction;
    target: AuditTargetType;
    /** Input fields worth keeping. Never one that can hold a secret, like a spec or a URL. */
    details: readonly string[];
    /** Optional safe summary for structured fields (never secrets). */
    summarize?: AuditDetailSummarizer;
};

const [auditMeta, getAuditMeta] = defineMeta("audit", (incoming: AuditMeta) => incoming);

/** Tags a procedure, so `organizationProcedure` records each call to it in the audit log. */
export function audit(
    action: AuditAction,
    target: AuditTargetType,
    details: readonly string[] = [],
    summarize?: AuditDetailSummarizer,
) {
    return auditMeta({ action, target, details, summarize });
}

export { getAuditMeta };

// The input field holding each target's id. A target that isn't there yet takes the output's id.
const targetKeys: Partial<Record<AuditTargetType, string>> = {
    api_key: "keyId",
    bucket: "resourceId",
    builder: "builderId",
    cluster: "clusterId",
    deployment: "deploymentId",
    environment: "environmentId",
    git_connection: "connectionId",
    group: "groupId",
    notification_channel: "channelId",
    oidc_provider: "id",
    project: "projectId",
    registry_login: "loginId",
    resource: "resourceId",
    s3_connection: "connectionId",
    sandbox_image: "imageId",
};

// Inputs aren't validated yet when an entry is written, so nothing in them bounds its size.
const MAX_TARGETS = 1000;

const text = v.pipe(v.string(), v.transform(auditText));

const uuid = v.pipe(v.string(), v.uuid(), v.toLowerCase());

const detail = v.union([text, v.number(), v.boolean()]);

// Only the plain fields of an input or output; anything else reads as missing.
const fields = v.record(
    v.string(),
    v.fallback(
        v.optional(v.union([v.string(), v.number(), v.boolean(), v.array(v.string())])),
        undefined,
    ),
);

type Fields = v.InferOutput<typeof fields>;

function readFields<T>(value: T): Fields {
    const parsed = v.safeParse(fields, value);

    return parsed.success ? parsed.output : {};
}

const declaration = v.object({
    entries: v.optional(v.record(v.string(), v.any()), {}),
    options: v.optional(v.array(v.any()), []),
});

const declaredFieldsCache = new WeakMap<AnyProcedure, readonly string[]>();

function cachedDeclaredFields(procedure: AnyProcedure): readonly string[] {
    const cached = declaredFieldsCache.get(procedure);

    if (cached) return cached;

    const result = declaredFields(procedure["~orpc"].inputSchemas);
    declaredFieldsCache.set(procedure, result);

    return result;
}

/**
 * The fields a procedure's input declares. Its handler never sees any other, so neither may the
 * audit log: an extra `resourceId` would point the entry at something the call didn't touch.
 */
export function declaredFields(schemas: AnyProcedure["~orpc"]["inputSchemas"]): string[] {
    return (schemas ?? []).flatMap((schema) => {
        const parsed = v.safeParse(declaration, schema);

        if (!parsed.success) return [];

        // A union or variant declares what any of its options does.
        return [...Object.keys(parsed.output.entries), ...declaredFields(parsed.output.options)];
    });
}

function read(value: Fields[string], schema: typeof text | typeof uuid) {
    const parsed = v.safeParse(schema, value);

    return parsed.success ? parsed.output : undefined;
}

async function readTargets(
    db: Context["db"],
    organizationId: string | null,
    type: AuditTargetType,
    input: Fields,
): Promise<AuditTarget[]> {
    const key = targetKeys[type];
    const single = read(key ? input[key] : undefined, type === "api_key" ? text : uuid);
    const many = type === "resource" ? v.safeParse(v.array(uuid), input.resourceIds) : undefined;
    const ids = single ? [single] : many?.success ? [...new Set(many.output)] : [];

    if (ids.length > MAX_TARGETS) return [{ name: `${ids.length} resources` }];

    if (!ids.length) return [{ name: read(input.name ?? input.slug ?? input.image, text) }];

    if (organizationId === null) return ids.map((id) => ({ id }));

    const names = new Map(
        (await auditTargetNames(db, type, organizationId, ids)).map(({ id, name }) => [id, name]),
    );

    return ids.map((id) => ({ id, name: names.get(id) }));
}

function readDetails<TInput>(
    meta: AuditMeta,
    input: Fields,
    rawInput: TInput,
): AuditEntry["details"] {
    const entries: [string, AuditDetailValue][] = meta.details.flatMap((key) => {
        const parsed = v.safeParse(detail, input[key]);

        return parsed.success ? [[key, parsed.output]] : [];
    });

    const extra = meta.summarize?.(rawInput);

    if (extra) {
        for (const [key, value] of Object.entries(extra)) {
            const parsed = v.safeParse(detail, value);

            if (parsed.success) entries.push([key, parsed.output]);
        }
    }

    return entries.length ? Object.fromEntries(entries) : null;
}

function actor({ apiKey, session }: Context) {
    if (apiKey)
        return { actorType: "api_key" as const, actorId: apiKey.id, actorName: apiKey.name };

    if (!session) throw new ORPCError("UNAUTHORIZED");

    return {
        actorType: "user" as const,
        actorId: session.user.id,
        actorName: session.user.name,
        actorEmail: session.user.email,
    };
}

/**
 * Runs a call, recording it when its procedure is tagged with `audit`. A null organization
 * records it in the install's own log. The entry is written first:
 * most actions reach clusters, Git hosts or S3, which no database transaction covers.
 */
export async function runAudited<TOutput, TResult extends { output: TOutput }, TInput>(
    context: Context,
    organizationId: string | null,
    procedure: AnyProcedure,
    rawInput: TInput,
    run: () => Promise<TResult>,
): Promise<TResult> {
    const meta = getAuditMeta(procedure);

    if (!meta) return run();

    const { db } = context;
    const raw = readFields(rawInput);

    const input: Fields = Object.fromEntries(
        cachedDeclaredFields(procedure).map((key) => [key, raw[key]]),
    );

    const targets = await readTargets(db, organizationId, meta.target, input);

    const ids = await startAudit(
        db,
        {
            ...actor(context),
            organizationId,
            ipAddress: context.ipAddress,
            action: meta.action,
            targetType: meta.target,
            details: readDetails(meta, input, rawInput),
            projectId: read(input.projectId, uuid),
        },
        targets,
    );

    let result: TResult;

    try {
        result = await run();
    } catch (error) {
        await finishAudit(
            db,
            ids,
            error instanceof ORPCError ? error.code : "INTERNAL_SERVER_ERROR",
        );

        throw error;
    }

    const [target] = targets;
    const output = readFields(result.output);

    // Only a target the action created: it had no id, or one the caller picked.
    const created =
        targets.length === 1 && target && (!target.id || !target.name)
            ? {
                  id: target.id ?? read(output.id, text),
                  name: read(output.name, text) ?? read(output.slug, text) ?? target.name,
              }
            : undefined;

    await finishAudit(
        db,
        ids,
        null,
        meta.target === "project" && created ? { ...created, projectId: created.id } : created,
    );

    return result;
}
