import {
    formatEnvValue,
    parseEnvLines,
    removeEnvVariable,
    setEnvVariable,
} from "@clowder/config/env-lines";
import { VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { ORPCError } from "@orpc/server";
import * as v from "valibot";
import YAML from "yaml";

import { hasScopeIn, type Access, type ScopeMeta } from "./scopes";

/** What someone without `resources:secrets` sees for a value, next to its name. */
export const HIDDEN_VALUE = "(hidden)";

const CHANGED_VALUE = "(hidden, changed)";

const LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration";

const readSecrets: ScopeMeta = { domain: "resources", action: "secrets" };

type Place = { projectId: string; environmentId: string };

export function canReadSecrets(access: Access, place: Place) {
    return hasScopeIn(access, readSecrets, place);
}

/** Whether a value only says where the real one is, like `{{ id.KEY }}`. */
function isReference(value: string) {
    return !value.replaceAll(VARIABLE_REFERENCE, "").trim();
}

/** `value` hidden, keeping the references in it: they say what it's made of, as the canvas draws. */
export function hideValue(value: string, changed = false) {
    if (isReference(value)) return value;

    return (
        (changed ? CHANGED_VALUE : HIDDEN_VALUE) + (value.match(VARIABLE_REFERENCE) ?? []).join("")
    );
}

/**
 * The names a `.env` sets. Comments go too, since a value may be commented out. Next to `live`,
 * what it's compared with, values that differ say so.
 */
export function hideEnvValues(env: string, live?: string) {
    const before = new Map(parseEnvLines(live ?? "").map(({ key, value }) => [key, value]));

    return parseEnvLines(env)
        .map(({ key, value }) => {
            const hidden = hideValue(value, (before.get(key) ?? value) !== value);

            return `${key}=${hidden && formatEnvValue(hidden)}\n`;
        })
        .join("");
}

/** Takes the values out of one parsed document, keeping track of whether it had any. */
class Hiding {
    hidden = false;

    // Anchors can be used many times over, or by themselves.
    readonly #seen = new Set<YAML.Node>();

    constructor(
        readonly document: YAML.Document,
        /** Compose fills `${NAME}` in; anywhere else that is the value itself. */
        readonly interpolates: boolean,
        /** The document's own map, when nothing in it says its kind. */
        readonly untyped: YAML.YAMLMap | null,
    ) {}

    resolve<T>(node: T) {
        return YAML.isAlias(node) ? node.resolve(this.document) : node;
    }

    #hide(node: YAML.Scalar, value: string, prefix = "") {
        if (!value || isReference(value) || (this.interpolates && /^\$\{\w+\}$/u.test(value)))
            return;

        this.hidden = true;
        node.value = prefix + hideValue(value);
        // `!!int (hidden)` wouldn't be written back.
        node.tag = undefined;
    }

    /** Every value of a map, or of a `NAME=value` list. */
    values<T>(target: T) {
        const node = this.resolve(target);

        if (!YAML.isNode(node) || YAML.isAlias(node) || this.#seen.has(node)) return;

        this.#seen.add(node);

        // A value may be commented out.
        if (node.comment || node.commentBefore) this.hidden = true;

        node.comment = null;
        node.commentBefore = null;

        if (YAML.isScalar(node)) this.#hide(node, String(node.value ?? ""));
        else if (YAML.isMap(node))
            for (const { key, value } of node.items) {
                if (YAML.isNode(key) && key.commentBefore) {
                    this.hidden = true;
                    key.commentBefore = null;
                }

                this.values(value);
            }
        else
            for (const item of node.items) {
                // `<<: [*one, *two]` merges maps; anything else is `NAME=value`.
                if (!YAML.isScalar(item)) {
                    this.values(item);
                    continue;
                }

                if (item.comment || item.commentBefore) this.hidden = true;

                item.comment = null;
                item.commentBefore = null;

                const [name = "", ...value] = String(item.value).split("=");

                this.#hide(item, value.join("="), `${name}=`);
            }
    }

    /** What `node` holds under the keys in `names`, or merges in, which may bring them. */
    under<T>(node: T, names: string[]) {
        const map = this.resolve(node);

        if (!YAML.isMap(map)) return;

        for (const { key, value } of map.items) {
            const name = this.resolve(key);

            if (YAML.isScalar(name) && (names.includes(String(name.value)) || name.source === "<<"))
                this.values(value);
        }
    }

    /** Calls `found` with each value in the document that is a list or map, and its key. */
    collections(found: (key: string, value: YAML.YAMLMap | YAML.YAMLSeq) => void) {
        YAML.visit(this.document, {
            Pair: (_, { key, value }) => {
                const name = this.resolve(key);
                const collection = this.resolve(value);

                if (YAML.isScalar(name) && YAML.isCollection(collection))
                    found(String(name.value), collection);
            },
        });
    }
}

/** Hides what a Compose file sets: environments, build arguments, and what inline configs hold. */
function hideComposeValues(hiding: Hiding) {
    // A label may have one of these names too, but it holds text.
    hiding.collections((key, value) => {
        if (key === "environment" || key === "args") hiding.values(value);
    });

    for (const list of ["configs", "secrets"]) {
        const files = hiding.resolve(hiding.document.get(list, true));

        if (YAML.isMap(files))
            for (const { value } of files.items) hiding.under(value, ["content"]);
    }
}

const DATA = ["data", "stringData", "binaryData"];

/** Hides what manifests set: each container's `env`, and what Secrets and ConfigMaps hold. */
function hideManifestValues(hiding: Hiding) {
    // At any depth, for the items of a List.
    YAML.visit(hiding.document, {
        Map: (_, map) => {
            const named = hiding.resolve(map.get("kind", true));
            const kind = YAML.isScalar(named) ? named.value : undefined;

            // A draft that doesn't say what it is may be either.
            if (kind === "Secret" || kind === "ConfigMap" || map === hiding.untyped)
                hiding.under(map, DATA);

            if (kind === "SecretList" || kind === "ConfigMapList") {
                const items = hiding.resolve(map.get("items", true));

                if (YAML.isSeq(items)) for (const item of items.items) hiding.under(item, DATA);
            }

            hiding.values(map.get(LAST_APPLIED, true));
        },
    });

    hiding.collections((key, value) => {
        if (key !== "env" || !YAML.isSeq(value)) return;

        for (const entry of value.items) {
            const variable = hiding.resolve(entry);

            hiding.under(variable, ["value"]);
        }
    });
}

/**
 * A Compose file or manifests without the values of its environments, Secrets and configs. The
 * rest of the file stays readable, so a password written into a `command` does too.
 */
export function hideSpecValues(spec: string) {
    try {
        let hidden = false;

        const documents = YAML.parseAllDocuments(spec, { merge: true });

        const texts = documents.map((document) => {
            if (document.errors.length) throw document.errors[0]!;

            const root = YAML.isMap(document.contents) ? document.contents : null;
            const compose = root?.has("services") && !root.has("kind");
            const manifest = root?.has("kind") && !root.has("services");
            const hiding = new Hiding(document, compose === true, root?.has("kind") ? null : root);

            // Unless it's clearly one of them, it's hidden as both.
            if (!manifest) hideComposeValues(hiding);

            if (!compose) hideManifestValues(hiding);

            hidden ||= hiding.hidden;

            return document.toString();
        });

        // Without a value to hide, the file keeps the formatting it was written with.
        return hidden ? texts.join("") : spec;
    } catch {
        // Nothing says where the values are in a file that can't be read.
        return HIDDEN_VALUE;
    }
}

/** `next` as `hideSpecValues` shows it, saying so when only hidden values differ from `live`. */
export function hideSpecChanges(live: string, next: string) {
    const hidden = hideSpecValues(next);

    return live !== next && hideSpecValues(live) === hidden
        ? `${hidden}\n# ${CHANGED_VALUE}\n`
        : hidden;
}

const inspected = v.optional(v.string());

// What the canvas shows of a container. Docker's whole answer also holds its environment, and the
// command and configs that Variables were filled into.
const containerSummary = v.object({
    Id: inspected,
    Name: inspected,
    Image: inspected,
    Created: inspected,
    Config: v.optional(v.object({ Image: inspected })),
    State: v.optional(
        v.object({
            Status: inspected,
            Health: v.nullish(v.object({ Status: inspected })),
            Error: inspected,
        }),
    ),
});

/** Whether Variables are filled into `spec`, so what was made from it may hold their values. */
export function interpolates(spec: string | null | undefined) {
    return spec?.includes("$") ?? false;
}

/** `text`, like a log line, without the values that were filled into what it's about. */
export function hideFilledValues(text: string, values: readonly string[]) {
    // The longest first, so none leaves part of another behind.
    return values
        .flatMap((value) => value.split("\n"))
        .filter((value) => value.trim())
        .toSorted((a, b) => b.length - a.length)
        .reduce(
            (line, value) =>
                line.replaceAll(
                    new RegExp(`(?<!\\w)${value.replaceAll(/[^\w\s]/gu, "\\$&")}(?!\\w)`, "g"),
                    HIDDEN_VALUE,
                ),
            text,
        );
}

/** A running container of what `spec` deployed, as `access` may see it. */
export function hideContainerValues<
    Item extends { container: v.InferInput<typeof containerSummary> | Record<string, unknown> },
>(access: Access, place: Place, spec: string | null | undefined, item: Item) {
    if (canReadSecrets(access, place)) return item;

    const summary = v.safeParse(containerSummary, item.container);

    if (!summary.success) return { ...item, container: {} };

    const { Config, ...container } = summary.output;

    // The image's name has its Variables filled in; `Image` is its id.
    return { ...item, container: interpolates(spec) ? container : { ...container, Config } };
}

const nullableText = v.nullable(v.string());

const settingsRow = v.looseObject({ env: v.optional(v.string()) });

const resourceRow = v.looseObject({
    projectId: v.string(),
    environmentId: v.string(),
    spec: nullableText,
    draftSpec: nullableText,
    settings: v.nullable(settingsRow),
    draftConfigFiles: v.nullable(v.record(v.string(), v.string())),
    updatedAt: v.date(),
});

/**
 * Marks a text with hidden values with when its resource last changed, so that what someone sends
 * back as the version they started from tells whether a value they couldn't see changed since.
 */
function marked(text: string, original: string, updatedAt: Date) {
    return text === original
        ? text
        : `${text.trimEnd()}\n# Hidden values as of ${updatedAt.toISOString()}\n`;
}

type Draft = {
    draftSpec: string | null;
    settings: v.InferOutput<typeof settingsRow> | null;
    updatedAt: Date;
};

/** The draft as someone its values are hidden from was shown it. */
export function shownDraft({ draftSpec, updatedAt }: Pick<Draft, "draftSpec" | "updatedAt">) {
    return draftSpec && marked(hideSpecValues(draftSpec), draftSpec, updatedAt);
}

/** The Variables as someone their values are hidden from was shown them. */
export function shownEnv(env: string, updatedAt: Date) {
    return marked(hideEnvValues(env), env, updatedAt);
}

/** A resource's settings without the values of its Variables; see `hideEnvValues` for `live`. */
export function hideSettings<Settings>(settings: Settings, live?: string | null): Settings {
    if (!v.is(settingsRow, settings) || !settings.env) return settings;

    return { ...settings, env: hideEnvValues(settings.env, live ?? undefined) };
}

function hideRow<Row extends v.InferOutput<typeof resourceRow>>(row: Row): Row {
    const { draftConfigFiles, settings } = row;

    return {
        ...row,
        spec: row.spec && hideSpecValues(row.spec),
        draftSpec: shownDraft(row),
        settings: settings?.env
            ? { ...settings, env: shownEnv(settings.env, row.updatedAt) }
            : settings,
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

const holdsHidden = (text: string) => text.includes(HIDDEN_VALUE) || text.includes(CHANGED_VALUE);

const wouldReplace = () =>
    new ORPCError("FORBIDDEN", {
        message: "Some values here are hidden from you, so saving would replace them.",
    });

/** Refuses saving what hiding left, which would replace the real values. */
export function assertNothingHidden(access: Access, place: Place, text: string) {
    if (holdsHidden(text) && !canReadSecrets(access, place)) throw wouldReplace();
}

/** `variables` with the stored value for each one sent back as it was shown, hidden. */
export function restoreHiddenValues(
    access: Access,
    place: Place,
    variables: Record<string, string>,
    stored: string,
) {
    if (canReadSecrets(access, place)) return variables;

    const real = new Map(parseEnvLines(stored).map(({ key, value }) => [key, value]));

    return Object.fromEntries(
        Object.entries(variables).map(([key, value]) => {
            if (!holdsHidden(value)) return [key, value];

            const kept = real.get(key);

            if (kept === undefined || ![hideValue(kept), hideValue(kept, true)].includes(value))
                throw wouldReplace();

            return [key, kept];
        }),
    );
}

/**
 * `env` holding exactly `variables`. Only changed lines are rewritten, so comments and quoting
 * survive: a single-quoted value keeps its `$` literal when the same value is sent back.
 */
export function withVariables(env: string, variables: Record<string, string>) {
    const current = new Map(parseEnvLines(env).map(({ key, value }) => [key, value]));

    try {
        let text = env;

        for (const key of current.keys())
            if (!Object.hasOwn(variables, key)) text = removeEnvVariable(text, key);

        for (const [key, value] of Object.entries(variables))
            if (current.get(key) !== value) text = setEnvVariable(text, key, value);

        return text;
    } catch (error) {
        throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Invalid variable value.",
        });
    }
}

/** Refuses committing a draft to Git with values its committer can't see, where they could. */
export function assertPublishable(
    access: Access,
    resource: Place & Pick<v.InferOutput<typeof resourceRow>, "draftSpec" | "draftConfigFiles">,
) {
    if (canReadSecrets(access, resource)) return;

    const { draftSpec, draftConfigFiles } = resource;

    if (
        !Object.keys(draftConfigFiles ?? {}).length &&
        (!draftSpec || hideSpecValues(draftSpec) === draftSpec)
    )
        return;

    throw new ORPCError("FORBIDDEN", {
        message:
            "This draft has values that are hidden from you, so you can't commit it. Deploy without committing instead.",
    });
}

/** Refuses taking values from where they're hidden to where they aren't. */
export function assertValuesStayHidden(access: Access, from: Place, to: Place) {
    if (canReadSecrets(access, from) || !canReadSecrets(access, to)) return;

    throw new ORPCError("FORBIDDEN", {
        message: "This would show you values that are hidden from you where they are now.",
    });
}
