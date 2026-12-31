import {
    formatEnvValue,
    parseAllAssignments,
    parseEnvLines,
    setEnvVariable,
    type EnvVariable,
} from "@clowder/config/env-lines";
import { VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { appSecret } from "@clowder/config/env";
import { isObject, isString } from "@clowder/uncloud/guards";
import { createHmac } from "node:crypto";
import { ORPCError } from "@orpc/server";
import * as v from "valibot";
import { readOctalModes } from "@clowder/config/yaml-modes";
import YAML from "yaml";

import { hasScope, hasScopeIn, type Access, type ScopeMeta } from "./scopes";

/** What someone without `resources:secrets` sees for a value, next to its name. */
export const HIDDEN_VALUE = "(hidden)";

const CHANGED_VALUE = "(hidden, changed)";

const LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration";

const readSecrets: ScopeMeta = { domain: "resources", action: "secrets" };

type Place = { projectId: string; environmentId: string };

export function canReadSecrets(access: Access, place: Place) {
    return hasScopeIn(access, readSecrets, place);
}

/** Whether `access` reads the values of every project there is. */
export function readsEveryValue({ grants }: Access) {
    return hasScope(grants, { ...readSecrets, orgWideOnly: true });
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

    #hide(node: YAML.Scalar, value: string, prefix = "", references = false) {
        if (!value || (this.interpolates && /^\$\{\w+\}$/u.test(value))) return;

        const hidden = references ? hideValue(value) : HIDDEN_VALUE;

        if (hidden === value) return;

        this.hidden = true;
        node.value = prefix + hidden;
        // `!!int (hidden)` wouldn't be written back.
        node.tag = undefined;
    }

    /** Every value of a map, or of a `NAME=value` list; `references` in them stay if they resolve. */
    values<T>(target: T, references = false) {
        const node = this.resolve(target);

        if (!YAML.isNode(node) || YAML.isAlias(node) || this.#seen.has(node)) return;

        this.#seen.add(node);

        if (YAML.isScalar(node)) this.#hide(node, String(node.value ?? ""), "", references);
        else if (YAML.isMap(node))
            for (const { value } of node.items) this.values(value, references);
        else
            for (const item of node.items) {
                // `<<: [*one, *two]` merges maps; anything else is `NAME=value`.
                if (!YAML.isScalar(item)) {
                    this.values(item, references);
                    continue;
                }

                const [name = "", ...value] = String(item.value).split("=");

                this.#hide(item, value.join("="), `${name}=`, references);
            }
    }

    /** The keys and values of a map, and of the maps merged into it. */
    entries<T>(target: T, seen = new Set<YAML.Node>()): [key: string, value: unknown][] {
        const node = this.resolve(target);

        if (!YAML.isCollection(node) || seen.has(node)) return [];

        seen.add(node);

        // `<<: [*one, *two]`
        if (YAML.isSeq(node)) return node.items.flatMap((item) => this.entries(item, seen));

        if (!YAML.isMap(node)) return [];

        return node.items.flatMap(({ key, value }): [string, unknown][] => {
            const name = this.resolve(key);

            if (!YAML.isScalar(name)) return [];

            return name.source === "<<" ? this.entries(value, seen) : [[String(name.value), value]];
        });
    }

    /** What `node` holds under the keys in `names`. */
    under<T>(node: T, names: string[], references = false) {
        if (!YAML.isMap(this.resolve(node))) return;

        for (const [name, value] of this.entries(node))
            if (names.includes(name)) this.values(value, references);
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

    for (const [name, items] of hiding.entries(hiding.document.contents))
        if (name === "configs" || name === "secrets")
            for (const [, file] of hiding.entries(items)) hiding.under(file, ["content"]);
        else if (name === "services")
            // Whatever is there instead of a map or list, which a draft may still have.
            for (const [, service] of hiding.entries(items)) {
                hiding.under(service, ["environment"]);

                for (const [field, build] of hiding.entries(service))
                    if (field === "build") hiding.under(build, ["args"]);
            }
}

const CONTAINERS = new Set(["containers", "initContainers", "ephemeralContainers"]);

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
        if (CONTAINERS.has(key) && YAML.isSeq(value))
            for (const container of value.items)
                for (const [field, env] of hiding.entries(container))
                    // Whatever is there instead of a list, which a draft may still have.
                    if (field === "env" && !YAML.isSeq(hiding.resolve(env))) hiding.values(env);

        if (key !== "env" || !YAML.isSeq(value)) return;

        for (const entry of value.items) {
            const variable = hiding.resolve(entry);

            if (YAML.isMap(variable)) hiding.under(variable, ["value"], true);
            else if (YAML.isNode(variable))
                YAML.visit(variable, { Scalar: (_, text) => hiding.values(text) });
        }
    });
}

/** `spec` with each comment replaced, read from its tokens so the rest stays exactly as written. */
function replaceComments(spec: string, replace: (comment: string) => string) {
    let text = "";
    let previous = "";

    for (const token of new YAML.Lexer().lex(spec)) {
        // The lexer announces a scalar, whose own text may start with a `#`.
        if (previous === YAML.CST.SCALAR) text += token;
        else if (token.startsWith("#")) text += replace(token.trimEnd());
        else if (
            ![YAML.CST.BOM, YAML.CST.DOCUMENT, YAML.CST.FLOW_END, YAML.CST.SCALAR].includes(token)
        )
            text += token;

        previous = token;
    }

    return text;
}

/** A short name for a text, which can't be turned back into it. */
function digest(kind: string, text: string) {
    return createHmac("sha256", appSecret())
        .update(`clowder/${kind}:${text}`)
        .digest("hex")
        .slice(0, 12);
}

const hideComment = (comment: string) => `# Hidden comment ${digest("comment", comment)}`;

/** The comments in `spec`, by how they're shown hidden. */
function commentsOf(spec: string | null) {
    const comments = new Map<string, string>();

    if (spec)
        replaceComments(spec, (comment) => {
            comments.set(hideComment(comment), comment);

            return comment;
        });

    return comments;
}

/** `spec` without its values, but with its comments. */
function hideScalars(spec: string) {
    try {
        const documents = YAML.parseAllDocuments(spec, { merge: true }).map((document) =>
            readOctalModes(document),
        );

        const parts = documents.map((document) => {
            if (document.errors.length) throw document.errors[0]!;

            const root = YAML.isMap(document.contents) ? document.contents : null;
            const compose = root?.has("services") && !root.has("kind");
            const manifest = root?.has("kind") && !root.has("services");
            const hiding = new Hiding(document, compose === true, root?.has("kind") ? null : root);

            // Unless it's clearly one of them, it's hidden as both.
            if (!manifest) hideComposeValues(hiding);

            if (!compose) hideManifestValues(hiding);

            return hiding;
        });

        // Without a value to hide, the file keeps the formatting it was written with.
        return parts.some((hiding) => hiding.hidden)
            ? documents.map((document) => document.toString()).join("")
            : spec;
    } catch {
        // Nothing says where the values are in a file that can't be read.
        return HIDDEN_VALUE;
    }
}

/**
 * A Compose file or manifests without the values of its environments, Secrets and configs, nor what
 * its comments say, since a value may be commented out. The rest stays readable, so a password
 * written into a `command` does too.
 */
export function hideSpecValues(spec: string) {
    return replaceComments(hideScalars(spec), hideComment);
}

/** Whether more than comments is hidden in `spec`. */
export function hidesValues(spec: string | null) {
    return spec !== null && hideScalars(spec) !== spec;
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
// command, configs and errors that Variables were filled into.
const containerSummary = v.object({
    Id: inspected,
    Name: inspected,
    Image: inspected,
    Created: inspected,
    State: v.optional(
        v.object({
            Status: inspected,
            Health: v.nullish(v.object({ Status: inspected })),
        }),
    ),
});

/** A hostname, which Variables may be filled into, as a name that still tells it from others. */
export function hideHost(host: string) {
    return `hidden-${digest("host", host)}`;
}

/** A running container, for someone who can't read its values: its image only as Docker's id for it. */
export function hideContainerValues<
    Item extends { container: v.InferInput<typeof containerSummary> | Record<string, unknown> },
>(readable: boolean, item: Item) {
    if (readable) return item;

    const summary = v.safeParse(containerSummary, item.container);

    return { ...item, container: summary.success ? summary.output : {} };
}

const readableSummary = v.object({
    ...containerSummary.entries,
    Config: v.optional(v.object({ Image: inspected })),
    State: v.optional(
        v.object({ ...containerSummary.entries.State.wrapped.entries, Error: inspected }),
    ),
});

/**
 * A container as `hideContainerValues` leaves it, and for a `browser` that may read its values only
 * what the canvas shows: Docker's whole answer is kilobytes for each container of every poll.
 */
export function shownContainer<Item extends Parameters<typeof hideContainerValues>[1]>(
    readable: boolean,
    browser: boolean,
    item: Item,
) {
    if (!readable || !browser) return hideContainerValues(readable, item);

    const summary = v.safeParse(readableSummary, item.container);

    return summary.success ? { ...item, container: summary.output } : item;
}

const nullableText = v.nullable(v.string());

// Its JSON columns aren't checked here: a row with odd ones still has values to hide.
const resourceRow = v.looseObject({
    projectId: v.string(),
    environmentId: v.string(),
    spec: nullableText,
    draftSpec: nullableText,
    settings: v.unknown(),
    draftConfigFiles: v.unknown(),
    draftRevision: v.number(),
    envRevision: v.number(),
});

const REVISION = /^# Hidden values, revision \d+$/u;

/**
 * Marks a text with hidden values with its revision, so that what someone sends back as the
 * version they started from tells whether a value they couldn't see changed since.
 */
function marked(text: string, original: string, revision: number) {
    return text === original ? text : `${text.trimEnd()}\n# Hidden values, revision ${revision}\n`;
}

type Revisions = v.InferOutput<typeof resourceRow>;

/** The draft as someone its values are hidden from was shown it. */
export function shownDraft({
    draftSpec,
    draftRevision,
}: Pick<Revisions, "draftSpec" | "draftRevision">) {
    return draftSpec && marked(hideSpecValues(draftSpec), draftSpec, draftRevision);
}

/** The Variables as someone their values are hidden from was shown them. */
export function shownEnv(env: string, { envRevision }: Pick<Revisions, "envRevision">) {
    return marked(hideEnvValues(env), env, envRevision);
}

/** A resource's settings with its Variables as `hide` shows them; anything malformed is hidden whole. */
export function hideSettings<Settings>(settings: Settings, hide: (env: string) => string) {
    if (!isObject(settings)) return null;

    const { env } = settings;

    if (env === undefined || env === null) return settings;

    // Still told apart, so the Variables page can say they can't be decrypted.
    if (isObject(env) && isString(env.unreadable))
        return { ...settings, env: { unreadable: HIDDEN_VALUE } };

    return { ...settings, env: isString(env) ? hide(env) : HIDDEN_VALUE };
}

function hideRow<Row extends v.InferOutput<typeof resourceRow>>(row: Row): Row {
    const { draftConfigFiles, settings } = row;

    return {
        ...row,
        spec: row.spec && hideSpecValues(row.spec),
        draftSpec: shownDraft(row),
        settings: hideSettings(settings, (env) => shownEnv(env, row)),
        draftConfigFiles: isObject(draftConfigFiles)
            ? Object.fromEntries(Object.keys(draftConfigFiles).map((file) => [file, HIDDEN_VALUE]))
            : null,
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

const isShownAs = (value: string, shown: string) =>
    shown === hideValue(value) || shown === hideValue(value, true);

const wouldReplace = () =>
    new ORPCError("FORBIDDEN", {
        message: "Some values here are hidden from you, so saving would replace them.",
    });

/** Refuses saving what hiding left, which would replace the real values. */
export function assertNothingHidden(access: Access, place: Place, text: string) {
    if (holdsHidden(text) && !canReadSecrets(access, place)) throw wouldReplace();
}

/**
 * The file someone sent back, with the comments that were hidden from them in `stored`. A comment
 * they removed stays removed.
 */
export function restoreComments(access: Access, place: Place, sent: string, stored: string | null) {
    if (canReadSecrets(access, place)) return sent;

    assertNothingHidden(access, place, sent);

    // Saved, it would be hidden whole, from its author too.
    if (sent.trim() && hideScalars(sent) === HIDDEN_VALUE)
        throw new ORPCError("BAD_REQUEST", { message: "Fix the YAML errors before saving." });

    const comments = commentsOf(stored);

    // NUL can't be in a stored file, so it marks the comment to take out, with its line if it has one.
    const restored = replaceComments(sent, (comment) => {
        if (REVISION.test(comment)) return "\0";

        const real = comments.get(comment);

        if (real === undefined && /^# Hidden comment [0-9a-f]{12}$/u.test(comment))
            throw new ORPCError("CONFLICT", {
                message: "A hidden comment changed. Reload the resource before saving it.",
            });

        return real ?? comment;
    });

    return restored.replaceAll(/^[ \t]*\0\n?/gmu, "").replaceAll("\0", "");
}

/** Refuses replacing a file with hidden values: nothing could tell what would be lost. */
export function assertSpecVisible(access: Access, resource: Place & { draftSpec: string | null }) {
    if (canReadSecrets(access, resource) || !hidesValues(resource.draftSpec)) return;

    throw new ORPCError("FORBIDDEN", {
        message:
            "This file has values that are hidden from you, so changing it takes the Secrets permission.",
    });
}

/**
 * What's wrong with a file its reader didn't send, only for someone who can read its values: one
 * with a `cause` repeats a parser, which may quote the file.
 */
export function hideFileError<Failure>(access: Access, place: Place, error: Failure) {
    if (!(error instanceof ORPCError) || error.code !== "BAD_REQUEST" || !error.cause) return error;

    if (canReadSecrets(access, place)) return error;

    return new ORPCError("BAD_REQUEST", {
        message:
            "The file or its Variables aren't valid. What's wrong may quote a value hidden from you, so seeing it takes the Secrets permission.",
    });
}

const isLiteral = ({ quote }: EnvVariable) => quote === "'";

/** Whether `sent` is `real` as it was shown, or as it is. */
function isUnchanged(real: EnvVariable, sent: EnvVariable) {
    if (sent.value === real.value && isLiteral(sent) === isLiteral(real)) return true;

    // Never shown in single quotes, so those on a value that isn't hidden were added.
    return isShownAs(real.value, sent.value) && (holdsHidden(sent.value) || !isLiteral(sent));
}

/** A Variable an edit keeps: `unchanged` with its stored lines, else with `lines`. */
type EnvEntry = { key: string; value: string; lines: string[]; unchanged: boolean };

/**
 * `stored` with exactly `next`, in that order. Unchanged Variables keep their own lines, and all of
 * them the comments above them.
 */
function patchEnv(stored: string, next: EnvEntry[]) {
    const before = parseEnvLines(stored);
    const known = new Map(before.map((entry) => [entry.key, entry]));
    const entries = next.map((entry) => ({ ...entry, real: known.get(entry.key) }));

    const position = new Map(entries.map(({ key }, index) => [key, index]));
    const kept = before.filter(({ key }) => position.has(key));
    const dropped = new Set<number>();
    let host = 0;

    for (const { key, start, end } of parseAllAssignments(stored)) {
        while (kept[host] && kept[host]!.end < start) host += 1;

        const index = position.get(key);
        const last = known.get(key)?.start === start;
        // An earlier assignment goes with the lines above the next Variable. The ones after it may
        // read it, so it stays, unless its own Variable changed or would now come before it.
        const below = position.get(kept[host]?.key ?? "") ?? Infinity;
        const stays = index !== undefined && (last || (next[index]?.unchanged && below <= index));

        if (!stays) for (let line = start; line <= end; line += 1) dropped.add(line);
    }

    const lines = stored ? stored.replace(/\n$/u, "").split("\n") : [];

    const between = (from: number, to: number) =>
        lines.slice(from, to).filter((_, index) => !dropped.has(from + index));

    const above = new Map<string, string[]>();
    let from = 0;

    for (const { key, start, end } of kept) {
        above.set(key, between(from, start));
        from = end + 1;
    }

    const rest = between(from, lines.length);
    const lastStored = entries.findLastIndex(({ real }) => real);

    const patched = entries.flatMap(({ key, lines: written, real, unchanged }, index) => [
        ...(above.get(key) ?? []),
        ...(real && unchanged ? lines.slice(real.start, real.end + 1) : written),
        ...(index === lastStored ? rest : []),
    ]);

    const text = [...(lastStored === -1 ? rest : []), ...patched].join("\n");
    const env = text === stored || !text ? text : `${text}\n`;
    const read = parseEnvLines(env);

    // A quote opened in one line and never closed can swallow the lines after it.
    if (
        read.length !== entries.length ||
        entries.some(({ key, value, real, unchanged }, index) => {
            const expected = real && unchanged ? real.value : value;

            return read[index]?.key !== key || read[index].value !== expected;
        })
    )
        throw new ORPCError("BAD_REQUEST", {
            message:
                "A value opens a quote it never closes, so this edit would change other variables. Close that quote first.",
        });

    return env;
}

/**
 * `stored` with what someone who can't see its values changed in `sent`: its order, and the lines
 * of new and changed Variables as written.
 */
export function patchHiddenEnv(stored: string, sent: string) {
    const known = new Map(parseEnvLines(stored).map((entry) => [entry.key, entry]));
    const lines = sent.replaceAll("\r", "").split("\n");

    return patchEnv(
        stored,
        parseEnvLines(sent).map((entry) => {
            const { key, value, start, end } = entry;
            const real = known.get(key);
            const unchanged = real !== undefined && isUnchanged(real, entry);

            if (!unchanged && holdsHidden(value)) throw wouldReplace();

            return { key, value, unchanged, lines: lines.slice(start, end + 1) };
        }),
    );
}

/** Runs an edit of a `.env`, whose helpers refuse one that would change other variables. */
function edited(edit: () => string) {
    try {
        return edit();
    } catch (error) {
        if (error instanceof ORPCError) throw error;

        throw new ORPCError("BAD_REQUEST", {
            message: error instanceof Error ? error.message : "Invalid variable value.",
        });
    }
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

            if (kept === undefined || !isShownAs(kept, value)) throw wouldReplace();

            return [key, kept];
        }),
    );
}

/**
 * `env` holding exactly `variables`. Only changed lines are rewritten, so comments and quoting
 * survive: a single-quoted value keeps its `$` literal when the same value is sent back.
 */
export function withVariables(env: string, variables: Record<string, string>) {
    const current = parseEnvLines(env);
    const known = new Map(current.map((entry) => [entry.key, entry]));

    const keys = [
        ...[...known.keys()].filter((key) => Object.hasOwn(variables, key)),
        ...Object.keys(variables).filter((key) => !known.has(key)),
    ];

    return edited(() =>
        patchEnv(
            env,
            keys.map((key) => {
                const value = variables[key]!;
                const real = known.get(key);

                if (real?.value === value) return { key, value, unchanged: true, lines: [] };

                // Set on its own, next to the quote it had, which decides whether `$` is literal.
                const line = setEnvVariable(real && isLiteral(real) ? `${key}=''` : "", key, value);

                return {
                    key,
                    value,
                    unchanged: false,
                    lines: [line.replace(/\n$/u, "")],
                };
            }),
        ),
    );
}

/**
 * Refuses committing a draft to Git with what its committer can't see, where they could. Comments
 * that are in `committed`, the file in Git, already are.
 */
export function assertPublishable(
    access: Access,
    resource: Place & Pick<v.InferOutput<typeof resourceRow>, "draftSpec" | "draftConfigFiles">,
    committed: string,
) {
    if (canReadSecrets(access, resource)) return;

    const { draftSpec, draftConfigFiles } = resource;

    const known = commentsOf(committed);
    const revealed = [...commentsOf(draftSpec).keys()].some((comment) => !known.has(comment));

    if (!Object.keys(draftConfigFiles ?? {}).length && !hidesValues(draftSpec) && !revealed) return;

    throw new ORPCError("FORBIDDEN", {
        message:
            "This draft has values or comments that are hidden from you, so you can't commit it. Deploy without committing instead.",
    });
}

/** Refuses taking values from where they're hidden to where they aren't. */
export function assertValuesStayHidden(access: Access, from: Place, to: Place) {
    if (canReadSecrets(access, from) || !canReadSecrets(access, to)) return;

    throw new ORPCError("FORBIDDEN", {
        message: "This would show you values that are hidden from you where they are now.",
    });
}
