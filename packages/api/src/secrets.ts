import { parseEnvLines } from "@clowder/config/env-lines";
import { VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { ORPCError } from "@orpc/server";
import * as v from "valibot";
import YAML from "yaml";

import { hasScopeIn, type Access, type ScopeMeta } from "./scopes";

/** What someone without `resources:secrets` sees for a value, next to its name. */
export const HIDDEN_VALUE = "(hidden)";

const LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration";

const readSecrets: ScopeMeta = { domain: "resources", action: "secrets" };

type Place = { projectId: string; environmentId: string };

export function canReadSecrets(access: Access, place: Place) {
    return hasScopeIn(access, readSecrets, place);
}

/** The names a `.env` sets. Comments go too, since a value may be commented out. */
export function hideEnvValues(env: string) {
    return parseEnvLines(env)
        .map(({ key }) => `${key}=${HIDDEN_VALUE}\n`)
        .join("");
}

/** Whether a value only names where the real one comes from: `${NAME}` or `{{ id.KEY }}`. */
function namesItsSource(value: string) {
    return (
        /^\$\{?\w+\}?$/u.test(value) || value.replaceAll(VARIABLE_REFERENCE, "").trim().length === 0
    );
}

/** Hides every value of a map or of a `NAME=value` list, following the anchors it uses. */
function hideValues(node: YAML.Node | null, document: YAML.Document) {
    if (YAML.isAlias(node)) hideValues(node.resolve(document) ?? null, document);
    else if (YAML.isScalar(node)) {
        if (node.value !== null && !namesItsSource(String(node.value))) node.value = HIDDEN_VALUE;
    } else if (YAML.isMap(node))
        for (const { value } of node.items) hideValues(YAML.isNode(value) ? value : null, document);
    else if (YAML.isSeq(node))
        for (const item of node.items) {
            // `<<: [*one, *two]` merges maps; anything else is `NAME=value`.
            if (!YAML.isScalar(item)) hideValues(YAML.isNode(item) ? item : null, document);
            else {
                const [name = "", ...value] = String(item.value).split("=");

                if (value.length && !namesItsSource(value.join("=")))
                    item.value = `${name}=${HIDDEN_VALUE}`;
            }
        }
}

/**
 * A Compose file or manifests without the values of its environments and Secrets. The rest of the
 * file stays readable, so a password written into a `command` does too.
 */
export function hideSpecValues(spec: string) {
    const documents = YAML.parseAllDocuments(spec, { merge: true });

    // Nothing says where the values are in a file that doesn't parse.
    if (documents.some((document) => document.errors.length)) return HIDDEN_VALUE;

    for (const document of documents) {
        if (document.get("kind") === "Secret")
            for (const key of ["data", "stringData"]) {
                const values = document.get(key, true);

                if (YAML.isNode(values)) hideValues(values, document);
            }

        YAML.visit(document, {
            Pair(_, { key, value }) {
                if (!YAML.isScalar(key) || !YAML.isNode(value)) return;

                if (key.value === "environment" || key.value === LAST_APPLIED)
                    hideValues(value, document);

                const entries = YAML.isAlias(value) ? value.resolve(document) : value;

                if (key.value === "env" && YAML.isMap(entries)) hideValues(entries, document);

                if (key.value === "env" && YAML.isSeq(entries))
                    for (const entry of entries.items) {
                        const container = YAML.isAlias(entry) ? entry.resolve(document) : entry;
                        const held = YAML.isMap(container) ? container.get("value", true) : null;

                        if (YAML.isNode(held)) hideValues(held, document);
                    }
            },
        });
    }

    const hidden = documents.map((document) => document.toString()).join("");

    // Without a value to hide, the file keeps the formatting it was written with.
    return hidden.includes(HIDDEN_VALUE) ? hidden : spec;
}

const nullableText = v.nullable(v.string());

const resourceRow = v.looseObject({
    projectId: v.string(),
    environmentId: v.string(),
    spec: nullableText,
    draftSpec: nullableText,
    settings: v.nullable(v.looseObject({ env: v.optional(v.string()) })),
    draftConfigFiles: v.nullable(v.record(v.string(), v.string())),
});

function hideRow<Row extends v.InferOutput<typeof resourceRow>>(row: Row): Row {
    const { settings, draftConfigFiles } = row;

    return {
        ...row,
        spec: row.spec && hideSpecValues(row.spec),
        draftSpec: row.draftSpec && hideSpecValues(row.draftSpec),
        settings: settings && {
            ...settings,
            ...(settings.env && { env: hideEnvValues(settings.env) }),
        },
        draftConfigFiles:
            draftConfigFiles &&
            Object.fromEntries(Object.keys(draftConfigFiles).map((file) => [file, HIDDEN_VALUE])),
    };
}

/** What a procedure returned, with the values of any resource row the caller can't see hidden. */
export function hideResourceValues<TOutput>(access: Access, output: TOutput): TOutput {
    if (Array.isArray(output))
        // SAFETY: each item keeps its own type.
        return output.map((item) => hideResourceValues(access, item)) as TOutput;

    if (!v.is(resourceRow, output) || canReadSecrets(access, output)) return output;

    return hideRow(output);
}

/** Refuses saving what hiding left, which would replace the real values. */
export function assertNothingHidden(access: Access, place: Place, text: string) {
    if (!text.includes(HIDDEN_VALUE) || canReadSecrets(access, place)) return;

    throw new ORPCError("FORBIDDEN", {
        message: "Some values here are hidden from you, so saving would replace them.",
    });
}

/** Refuses taking values from where they're hidden to where they aren't. */
export function assertValuesStayHidden(access: Access, from: Place, to: Place) {
    if (canReadSecrets(access, from) || !canReadSecrets(access, to)) return;

    throw new ORPCError("FORBIDDEN", {
        message: "This would show you values that are hidden from you where they are now.",
    });
}
