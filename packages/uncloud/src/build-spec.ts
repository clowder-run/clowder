import { createHash } from "node:crypto";
import { posix } from "node:path";
import * as v from "valibot";
import YAML from "yaml";
import { ComposeVariableError } from "./compose";
import { isObject } from "./guards";

/** Where built images live on the machines. Nothing serves this name, so it is never pulled. */
export const IMAGE_REGISTRY = "clowder.internal";

/** A service whose image Clowder builds, with paths as its Compose file writes them. */
export type ImageBuild = {
    service: string;
    context: string;
    /** Relative to the context. */
    dockerfile: string;
    target: string | undefined;
    args: Record<string, string>;
};

const SUPPORTED_KEYS = new Set(["context", "dockerfile", "target", "args"]);

/** Plain values, so `build: *alias` and `<<: *base` read as Compose reads them. */
function composeConfig(compose: string) {
    const config: unknown = YAML.parse(compose, { merge: true, maxAliasCount: 100 });

    return isObject(config) ? config : {};
}

// An interpolated Compose file writes a literal `$` as `$$`.
const literal = (value: string) => value.replaceAll("$$", "$");

const scalar = v.union([v.string(), v.number(), v.boolean()]);

const buildArguments = v.union([v.array(v.string()), v.record(v.string(), v.nullable(scalar))]);

// `build: .` is short for `build: { context: . }`.
const buildSection = v.union([
    v.pipe(
        v.string(),
        v.transform((context) => ({
            context,
            dockerfile: undefined,
            target: undefined,
            args: undefined,
        })),
    ),
    v.object({
        context: v.optional(v.string()),
        dockerfile: v.optional(v.string()),
        target: v.optional(v.string()),
        args: v.nullish(buildArguments),
    }),
]);

/** Build arguments as a map; each needs a value, since the worker has no environment to take it from. */
function buildArgs(service: string, args: v.InferOutput<typeof buildArguments>) {
    const entries = Array.isArray(args)
        ? args.map((entry) => {
              const separator = entry.indexOf("=");

              return separator === -1
                  ? ([entry, null] as const)
                  : ([entry.slice(0, separator), entry.slice(separator + 1)] as const);
          })
        : Object.entries(args);

    return Object.fromEntries(
        entries.map(([key, value]) => {
            if (value === null)
                throw new ComposeVariableError(
                    `Service ${service} sets no value for the build argument ${key}. Write it as ${key}: \${${key}} and add ${key} to the resource's Variables.`,
                );

            return [key, literal(String(value))];
        }),
    );
}

/**
 * The services a deploy builds: those with `build` and no `image`, or with `pull_policy: build`.
 * One with both otherwise keeps pulling its image, as it did before Clowder built any.
 */
export function composeBuilds(compose: string): ImageBuild[] {
    const { services } = composeConfig(compose);

    // TODO: build services without a Dockerfile with Railpack, which is another BuildKit frontend.
    return Object.entries(isObject(services) ? services : {}).flatMap(([name, service]) => {
        if (!isObject(service) || !service.build) return [];

        if (service.image && service.pull_policy !== "build") return [];

        const unsupported = Object.keys(isObject(service.build) ? service.build : {}).find(
            (key) => !SUPPORTED_KEYS.has(key) && !key.startsWith("x-"),
        );

        if (unsupported)
            throw new ComposeVariableError(
                `Service ${name} uses build.${unsupported}, which Clowder can't build with. It supports context, dockerfile, target and args.`,
            );

        const parsed = v.safeParse(buildSection, service.build);

        if (!parsed.success)
            throw new ComposeVariableError(
                `Service ${name} has a build section Clowder can't read. Its context, dockerfile and target are text, and args a map or a list.`,
            );

        const { context = ".", dockerfile = "Dockerfile", target, args } = parsed.output;

        return [
            {
                service: name,
                context: literal(context),
                dockerfile: literal(dockerfile),
                target: target && literal(target),
                args: buildArgs(name, args ?? {}),
            },
        ];
    });
}

/** `path` from `directory` as a repository path; both context and Dockerfile must stay inside it. */
export function repositoryPath(service: string, directory: string, path: string) {
    if (path.includes("://") || path.startsWith("git@"))
        throw new ComposeVariableError(
            `Service ${service} builds from ${path}. Clowder only builds from the resource's own repository.`,
        );

    const resolved = posix.normalize(posix.join(directory, path));

    if (posix.isAbsolute(path) || resolved === ".." || resolved.startsWith("../"))
        throw new ComposeVariableError(
            `Service ${service} builds from ${path}, which is outside the repository.`,
        );

    return resolved;
}

const nameComponent = (value: string) =>
    value
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/gu, "-")
        .replaceAll(/^-|-$/gu, "") || "app";

/** The repository of every image built for a resource. */
export const resourceImages = (slug: string) => `${IMAGE_REGISTRY}/${nameComponent(slug)}`;

/**
 * Names an image after what it's built from, so deploying the same commit and settings again
 * changes no service.
 */
export function builtImage(slug: string, commit: string, build: ImageBuild) {
    const settings = createHash("sha256").update(JSON.stringify(build)).digest("hex");

    return `${resourceImages(slug)}/${nameComponent(build.service)}:${commit.slice(0, 12)}-${settings.slice(0, 12)}`;
}

/** The Compose file with each built service running its image instead of building it. */
export function withBuiltImages(compose: string, images: Record<string, string>) {
    const doc = YAML.parseDocument(compose);
    let aliased = false;

    YAML.visit(doc, {
        Alias() {
            aliased = true;

            return YAML.visit.BREAK;
        },
    });

    for (const [name, image] of Object.entries(images)) {
        const service = doc.getIn(["services", name], true);

        // An aliased or merged service shares its map with others, so only a plain one is edited in place.
        if (aliased || !YAML.isMap(service)) return withResolvedImages(compose, images);

        service.delete("build");
        // The image is only on the machines, so pulling it could never work.
        service.set("image", image);
        service.set("pull_policy", "never");
    }

    return String(doc);
}

/** `withBuiltImages` for files with aliases: resolves them, which rewrites the whole file. */
function withResolvedImages(compose: string, images: Record<string, string>) {
    const config = composeConfig(compose);
    const services = isObject(config.services) ? config.services : {};

    for (const [name, image] of Object.entries(images)) {
        const { build: _, ...service } = isObject(services[name]) ? services[name] : {};

        services[name] = { ...service, image, pull_policy: "never" };
    }

    return YAML.stringify({ ...config, services }, { aliasDuplicateObjects: false });
}

/**
 * What a deployment built, as the Compose file says it: variables stay unresolved, so no secret
 * is recorded. `builder` is the Compose file of the builder it ran on.
 */
export function buildSpec(
    deployedSpec: string,
    images: Record<string, string>,
    commit: string,
    builder: { name: string; compose: string },
) {
    const { services } = composeConfig(deployedSpec);

    return YAML.stringify(
        {
            "x-commit": commit,
            services: Object.fromEntries(
                Object.entries(images).map(([name, image]) => {
                    const service = isObject(services) ? services[name] : undefined;

                    return [name, { build: isObject(service) ? service.build : ".", image }];
                }),
            ),
            "x-builder": { name: builder.name, ...composeConfig(builder.compose) },
        },
        { aliasDuplicateObjects: false },
    );
}
