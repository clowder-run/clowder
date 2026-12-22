import {
    formatEnvValue,
    parseEnvLines,
    removeEnvVariable,
    setEnvVariable,
} from "@clowder/config/env-lines";
import { VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { appSecret } from "@clowder/config/env";
import { createHmac } from "node:crypto";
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
        this.lookForComments(node);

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

    /** A comment among the values may be an old one. */
    lookForComments(root: YAML.Node) {
        YAML.visit(root, {
            Node: (_, { comment, commentBefore }) => {
                if (comment || commentBefore) this.hidden = true;
            },
        });
    }

    dropComments() {
        const drop = (node: { comment?: string | null; commentBefore?: string | null }) => {
            node.comment = null;
            node.commentBefore = null;
        };

        drop(this.document);
        YAML.visit(this.document, { Node: (_, node) => drop(node) });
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

    for (const [name, files] of hiding.entries(hiding.document.contents))
        if (name === "configs" || name === "secrets")
            for (const [, file] of hiding.entries(files)) hiding.under(file, ["content"]);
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

        hiding.lookForComments(value);

        for (const entry of value.items) {
            const variable = hiding.resolve(entry);

            hiding.under(variable, ["value"], true);
        }
    });
}

/**
 * A Compose file or manifests without the values of its environments, Secrets and configs. A file
 * with any loses its comments too, wherever they are. The rest stays readable, so a password
 * written into a `command` does too.
 */
export function hideSpecValues(spec: string) {
    try {
        const documents = YAML.parseAllDocuments(spec, { merge: true });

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

        // Without a value to hide, the file stays as it was written.
        if (!parts.some((hiding) => hiding.hidden)) return spec;

        for (const hiding of parts) hiding.dropComments();

        return documents.map((document) => document.toString()).join("");
    } catch {
        // Nothing says where the values are in a file that can't be read.
        return HIDDEN_VALUE;
    }
}

/** Whether `spec` looks different to someone who can't see values. */
export function hidesValues(spec: string | null) {
    return spec !== null && hideSpecValues(spec) !== spec;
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
    const digest = createHmac("sha256", appSecret()).update(`clowder/host:${host}`).digest("hex");

    return `hidden-${digest.slice(0, 12)}`;
}

/** A running container as `access` may see it, its image only as the id Docker gave it. */
export function hideContainerValues<
    Item extends { container: v.InferInput<typeof containerSummary> | Record<string, unknown> },
>(access: Access, place: Place, item: Item) {
    if (canReadSecrets(access, place)) return item;

    const summary = v.safeParse(containerSummary, item.container);

    return { ...item, container: summary.success ? summary.output : {} };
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
    draftRevision: v.number(),
    envRevision: v.number(),
});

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
        settings: settings?.env ? { ...settings, env: shownEnv(settings.env, row) } : settings,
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

/** Refuses replacing a file that's partly hidden: nothing could tell what would be lost. */
export function assertSpecVisible(access: Access, resource: Place & { draftSpec: string | null }) {
    if (canReadSecrets(access, resource) || !hidesValues(resource.draftSpec)) return;

    throw new ORPCError("FORBIDDEN", {
        message:
            "This file has values that are hidden from you, so changing it takes the Secrets permission.",
    });
}

/**
 * `stored` with what someone who can't see its values changed in `sent`. The rest keeps its lines:
 * their order, quoting and comments, which they were never shown.
 */
export function patchHiddenEnv(stored: string, sent: string) {
    const before = new Map(parseEnvLines(stored).map(({ key, value }) => [key, value]));
    const entries = parseEnvLines(sent);
    const kept = new Set(entries.map(({ key }) => key));

    return edited(() => {
        let text = stored;

        for (const key of before.keys()) if (!kept.has(key)) text = removeEnvVariable(text, key);

        for (const { key, value, quote } of entries) {
            const real = before.get(key);

            if (value === real || (real !== undefined && isShownAs(real, value))) continue;

            if (holdsHidden(value)) throw wouldReplace();

            text = setEnvVariable(text, key, value, key, quote === "'");
        }

        return text;
    });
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
    const current = new Map(parseEnvLines(env).map(({ key, value }) => [key, value]));

    return edited(() => {
        let text = env;

        for (const key of current.keys())
            if (!Object.hasOwn(variables, key)) text = removeEnvVariable(text, key);

        for (const [key, value] of Object.entries(variables))
            if (current.get(key) !== value) text = setEnvVariable(text, key, value);

        return text;
    });
}

/** Refuses committing a draft to Git with values its committer can't see, where they could. */
export function assertPublishable(
    access: Access,
    resource: Place & Pick<v.InferOutput<typeof resourceRow>, "draftSpec" | "draftConfigFiles">,
) {
    if (canReadSecrets(access, resource)) return;

    const { draftSpec, draftConfigFiles } = resource;

    if (!Object.keys(draftConfigFiles ?? {}).length && !hidesValues(draftSpec)) return;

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
