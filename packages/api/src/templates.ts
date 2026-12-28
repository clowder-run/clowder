import { randomBytes, randomInt, randomUUID } from "node:crypto";
import * as v from "valibot";
import YAML from "yaml";
import { parseEnv } from "@clowder/config/env-lines";
import { VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { databaseEngines } from "./databases";

// Bundled at build time: adding a template needs a rebuild, but there is no runtime
// filesystem access, so app ids and versions can never escape the templates folder.
const files = import.meta.glob<string>(
    [
        "../../../templates/*/manifest.json",
        // `k8s.yaml` is the version's Kubernetes manifests, next to its Compose file.
        "../../../templates/*/versions/*/{compose.yaml,compose.yml,k8s.yaml,.env}",
        // Companion resources, e.g. `versions/18/db/compose.yaml`.
        "../../../templates/*/versions/*/*/{compose.yaml,compose.yml,.env}",
    ],
    // `exhaustive` makes the glob include dotfiles (`.env`).
    { eager: true, exhaustive: true, query: "?raw", import: "default" },
);

const logos = import.meta.glob<string>("../../../templates/*/logo.{svg,png}", {
    eager: true,
    query: "?inline",
    import: "default",
});

const SEGMENT = "[A-Za-z0-9][A-Za-z0-9._-]*";

const PATH = new RegExp(
    `/templates/(${SEGMENT})/(?:versions/(${SEGMENT})/(?:(${SEGMENT})/)?)?([^/]+)$`,
    "u",
);

const manifestSchema = v.intersect([
    v.object({
        name: v.pipe(v.string(), v.trim(), v.minLength(1)),
        description: v.pipe(v.string(), v.trim(), v.minLength(1)),
        icon: v.optional(v.pipe(v.string(), v.regex(new RegExp(`^${SEGMENT}$`, "u")))),
        tags: v.optional(v.array(v.string()), []),
        // The version folder offered first, for folders that don't sort newest first by name,
        // like `latest` beside `nightly`.
        defaultVersion: v.optional(v.pipe(v.string(), v.regex(new RegExp(`^${SEGMENT}$`, "u")))),
        // Companion resources by folder name. An `engine` makes one a database; each version
        // folder holds `<key>/compose.yaml` and `<key>/.env` for it.
        resources: v.optional(
            v.record(
                v.pipe(v.string(), v.regex(new RegExp(`^${SEGMENT}$`, "u"))),
                v.object({
                    name: v.pipe(v.string(), v.trim(), v.minLength(1)),
                    engine: v.optional(v.picklist(databaseEngines)),
                }),
            ),
            {},
        ),
    }),
    // Database templates name their engine; it is stored in the resource's `settings.engine`.
    v.variant("type", [
        v.object({ type: v.literal("compose") }),
        v.object({ type: v.literal("database"), engine: v.picklist(databaseEngines) }),
    ]),
]);

export interface TemplateFiles {
    compose: string;
    env: string;
}

export interface TemplateVersion extends TemplateFiles {
    /** Kubernetes manifests for this version, if it runs on Kubernetes clusters too. */
    k8s?: string;
    /** Companion resources by manifest key: `{{ key.NAME }}` reads their Variables, `{{ app.NAME }}` the app's. */
    companions: Record<string, TemplateFiles>;
}

export type Template = v.InferOutput<typeof manifestSchema> & {
    appId: string;
    logo: string | null;
    versions: Record<string, TemplateVersion>;
};

function loadTemplates() {
    const apps = new Map<
        string,
        {
            manifest?: string;
            logo?: string;
            versions: Record<
                string,
                Partial<TemplateFiles> & {
                    k8s?: string;
                    companions: Record<string, Partial<TemplateFiles>>;
                }
            >;
        }
    >();

    const app = (id: string) => apps.get(id) ?? apps.set(id, { versions: {} }).get(id)!;

    for (const [path, content] of Object.entries(files)) {
        const [, appId, version, companion, file] = PATH.exec(path) ?? [];

        if (!appId || !file) continue;

        if (!version) {
            app(appId).manifest = content;
            continue;
        }

        const versionEntry = (app(appId).versions[version] ??= { companions: {} });
        const entry = companion ? (versionEntry.companions[companion] ??= {}) : versionEntry;

        if (file === ".env") entry.env = content;
        else if (file === "k8s.yaml") versionEntry.k8s = content;
        else entry.compose ??= content;
    }

    for (const [path, logo] of Object.entries(logos)) {
        const [, appId, , , file] = PATH.exec(path) ?? [];

        // Prefer logo.svg over logo.png.
        if (appId && (file === "logo.svg" || !app(appId).logo)) app(appId).logo = logo;
    }

    const templates: Template[] = [];

    for (const [appId, { manifest, logo, versions }] of apps) {
        const parsed = v.safeParse(manifestSchema, JSON.parse(manifest ?? "null"));

        if (!parsed.success) continue;

        const keys = Object.keys(parsed.output.resources);

        const valid = Object.entries(versions).flatMap(
            ([version, { compose, env, k8s, companions }]) => {
                // A version only ships the companions it needs; the manifest names every one.
                const found = keys.flatMap((key) => {
                    const entry = companions[key];

                    return entry?.compose
                        ? [[key, { compose: entry.compose, env: entry.env ?? "" }] as const]
                        : [];
                });

                return compose
                    ? [
                          [
                              version,
                              {
                                  compose,
                                  env: env ?? "",
                                  ...(k8s && { k8s }),
                                  companions: Object.fromEntries(found),
                              },
                          ] as const,
                      ]
                    : [];
            },
        );

        if (valid.length === 0) continue;

        templates.push({
            ...parsed.output,
            appId,
            logo:
                logo ??
                (parsed.output.icon ? `https://api.svgl.app/svg/${parsed.output.icon}.svg` : null),
            versions: Object.fromEntries(valid),
        });
    }

    return templates.toSorted((a, b) => a.name.localeCompare(b.name));
}

export const templates = loadTemplates();

const volumeSchema = v.union([
    v.pipe(
        v.string(),
        v.transform((spec) => {
            const [source = "", target] = spec.split(":");

            return target ? { source, target } : { source: null, target: source };
        }),
    ),
    v.object({ source: v.optional(v.string(), ""), target: v.string() }),
]);

const summarySchema = v.object({
    services: v.record(
        v.string(),
        v.nullish(
            v.object({
                image: v.optional(v.string()),
                volumes: v.optional(v.array(volumeSchema), []),
            }),
        ),
    ),
});

/** Services (with image and volume mounts) and the env keys a template version generates secrets for, across all its resources. */
export function summarizeVersion({
    companions = {},
    ...app
}: TemplateFiles & Partial<TemplateVersion>) {
    const all = [app, ...Object.values(companions)];

    return {
        services: all.flatMap(({ compose }) =>
            Object.entries(v.parse(summarySchema, YAML.parse(compose)).services).map(
                ([name, service]) => ({
                    name,
                    image: service?.image ?? null,
                    volumes: (service?.volumes ?? []).map(({ source, target }) => ({
                        source: source || null,
                        target,
                    })),
                }),
            ),
        ),
        // An app and its companion can both set a key (Seafile's REDIS_PASSWORD); the UI keys by it.
        secrets: [
            ...new Set(
                all.flatMap(({ env }) =>
                    env
                        .split("\n")
                        .flatMap(
                            (line) =>
                                /^\s*([\w.-]+)\s*=.*\{\{.+\}\}/u.exec(line)?.slice(1, 2) ?? [],
                        ),
                ),
            ),
        ],
        required: [...new Set(all.flatMap(({ env }) => requiredVariables(env)))],
    };
}

/** Points `{{ key.NAME }}` at that key's resource id, the form the canvas follows and resolves. */
export function linkCompanions(env: string, ids: Record<string, string>) {
    return env.replaceAll(VARIABLE_REFERENCE, (reference, key: string, name: string) => {
        const id = ids[key];

        return id ? `{{ ${id}.${name} }}` : reference;
    });
}

/**
 * Writes each `.env` value, or the user's for a required `KEY=`, into the container env entries of
 * that name that have neither `value` nor `valueFrom`, so one `.env` serves a version's Compose
 * file and its `k8s.yaml`. Values are taken as written: Kubernetes doesn't interpolate `${…}`.
 */
export function seedManifestEnv(manifests: string, env: string, variables: Record<string, string>) {
    const values = parseEnv(env);
    const documents = YAML.parseAllDocuments(manifests);

    for (const document of documents)
        YAML.visit(document, {
            Pair(_, pair) {
                if (!YAML.isScalar(pair.key) || pair.key.value !== "env" || !YAML.isSeq(pair.value))
                    return;

                for (const entry of pair.value.items) {
                    if (!YAML.isMap(entry) || entry.has("value") || entry.has("valueFrom"))
                        continue;

                    const name = String(entry.get("name"));
                    // A required `KEY=` parses as empty.
                    const value = values[name] || variables[name];

                    if (value !== undefined) entry.set("value", value);
                }
            },
        });

    // Each document after the first prints its own `---`.
    return documents.map((document) => document.toString()).join("");
}

// `KEY=` with no value marks a variable the user must fill in before deploying.
const REQUIRED = /^[ \t]*([\w.-]+)[ \t]*=[ \t]*$/gmu;

export function requiredVariables(env: string) {
    return Array.from(env.matchAll(REQUIRED), ([, key = ""]) => key);
}

/** Fill every `KEY=` line with the user's value, quoted so `parseEnv` keeps `#` and spaces. */
export function fillVariables(env: string, values: Record<string, string>) {
    return env.replaceAll(REQUIRED, (line, key: string) => {
        const value = values[key];
        const quote = ["'", '"', "`"].find((q) => !value?.includes(q));

        if (value === undefined || !quote || /[\r\n]/u.test(value)) return line;

        // Compose interpolation runs on .env values; `$$` keeps a literal `$`.
        return `${key}=${quote}${value.replaceAll("$", () => "$$")}${quote}`;
    });
}

// Only letters and digits: templates put secrets in URLs (`postgresql://user:pass@host`) and on
// command lines, where `/`, `+` or a leading `-` would break them.
const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Replace every `{{ UUID }}`, `{{ N }}` and `{{ HEX N }}` placeholder with a fresh random value, and `{{ DNS }}` with the cluster domain. */
export function expandSecrets(text: string, domain?: string): string {
    return text.replaceAll(
        /\{\{\s*(UUID|DNS|(?:HEX\s+)?\d+)\s*\}\}/giu,
        (placeholder, token: string) => {
            if (token.toUpperCase() === "UUID") return randomUUID();

            if (token.toUpperCase() === "DNS") {
                if (!domain) throw new Error("This cluster has no reserved domain for {{ DNS }}.");

                return domain;
            }

            const length = Number(token.replace(/^HEX\s+/iu, ""));

            if (length < 1 || length > 256)
                throw new Error(`Invalid secret placeholder ${placeholder}.`);

            if (!/^\d/u.test(token))
                return randomBytes(Math.ceil(length / 2))
                    .toString("hex")
                    .slice(0, length);

            return Array.from({ length }, () => ALPHANUMERIC[randomInt(ALPHANUMERIC.length)]).join(
                "",
            );
        },
    );
}
