import { createHash } from "node:crypto";
import { posix } from "node:path";
import * as v from "valibot";
import YAML from "yaml";
import { parseComposeDocument } from "./compose-document";
import { ComposeVariableError } from "./compose";
import { buildHttpSpec } from "./ingress";
import { isObject } from "./guards";

/** Where built images live on the machines. Nothing serves this name, so it is never pulled. */
export const IMAGE_REGISTRY = "clowder.internal";

/** A service whose image Clowder builds, with paths as its Compose file writes them. */
export type ImageBuild = {
    service: string;
    context: string;
    /** Relative to the context. Unset, `Dockerfile` builds it when the checkout has one, else Railpack does. */
    dockerfile: string | undefined;
    /** `x-railpack`, which builds with Railpack even beside a Dockerfile. */
    railpack: boolean;
    /** The commands `x-railpack` sets, as Railpack's own variables; unset ones it detects. */
    railpackEnv: Record<string, string>;
    target: string | undefined;
    args: Record<string, string>;
};

const SUPPORTED_KEYS = new Set(["context", "dockerfile", "target", "args"]);

// `x-railpack`'s commands and the variables Railpack reads them from.
const RAILPACK_COMMANDS = [
    ["install", "RAILPACK_INSTALL_CMD"],
    ["build", "RAILPACK_BUILD_CMD"],
    ["start", "RAILPACK_START_CMD"],
] as const;

const railpackCommands = v.strictObject({
    install: v.optional(v.string()),
    build: v.optional(v.string()),
    start: v.optional(v.string()),
});

// `true`, or the commands to run instead of the ones Railpack detects.
const railpackSection = v.union([v.boolean(), railpackCommands]);

/** Plain values, so `build: *alias` and `<<: *base` read as Compose reads them. */
function composeConfig(compose: string): Record<string, unknown> {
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
            "x-railpack": undefined,
        })),
    ),
    v.object({
        context: v.optional(v.string()),
        dockerfile: v.optional(v.string()),
        target: v.optional(v.string()),
        args: v.nullish(buildArguments),
        "x-railpack": v.optional(railpackSection),
    }),
]);

/** Build arguments as a map; each needs a value, since the worker has no environment to take it from. */
const BUILD_ARG_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;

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
            if (!BUILD_ARG_KEY.test(key))
                throw new ComposeVariableError(
                    `Service ${service} has an invalid build argument name "${key}". Use letters, digits and underscores only.`,
                );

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

    return Object.entries(isObject(services) ? services : {}).flatMap(([name, service]) => {
        if (!isObject(service) || !service.build) return [];

        if (service.image && service.pull_policy !== "build") return [];

        const unsupported = Object.keys(isObject(service.build) ? service.build : {}).find(
            (key) => !SUPPORTED_KEYS.has(key) && !key.startsWith("x-"),
        );

        if (unsupported)
            throw new ComposeVariableError(
                `Service ${name} uses build.${unsupported}, which Clowder can't build with. It supports context, dockerfile, target, args and x-railpack.`,
            );

        const parsed = v.safeParse(buildSection, service.build);

        if (!parsed.success)
            throw new ComposeVariableError(
                `Service ${name} has a build section Clowder can't read. Its context, dockerfile and target are text, args a map or a list, and x-railpack true, false or a map of install, build and start commands.`,
            );

        const {
            context = ".",
            dockerfile,
            target,
            args,
            "x-railpack": section = false,
        } = parsed.output;

        const railpack = section !== false;

        const commands: v.InferOutput<typeof railpackCommands> =
            section === true || section === false ? {} : section;

        if (railpack && dockerfile)
            throw new ComposeVariableError(
                `Service ${name} sets both dockerfile and x-railpack. Remove one: Railpack builds without a Dockerfile.`,
            );

        return [
            {
                service: name,
                context: literal(context),
                dockerfile: dockerfile && literal(dockerfile),
                railpack,
                railpackEnv: Object.fromEntries(
                    RAILPACK_COMMANDS.flatMap(([key, variable]) => {
                        const command = commands[key];

                        return command ? [[variable, literal(command)]] : [];
                    }),
                ),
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

// Railway's convention, which Railpack apps follow: listen on `$PORT`.
const APP_PORT = 8080;

/**
 * The Compose file of an app source: one service named after the repository, built from `path`,
 * a Dockerfile or a directory, listening on the port it sets as `PORT`. With `ingress`, that port
 * is on HTTPS at the cluster's reserved domain, which a port without a hostname needs.
 */
export function appCompose(repositoryUrl: string, path: string, isFile: boolean, ingress: boolean) {
    const repository =
        repositoryUrl
            .replace(/\.git$/u, "")
            .split(/[/:]/u)
            .at(-1) ?? "";

    const build = isFile
        ? { context: posix.dirname(path), dockerfile: posix.basename(path) }
        : { context: path };

    return YAML.stringify({
        services: {
            [nameComponent(repository)]: {
                build,
                environment: { PORT: String(APP_PORT) },
                ...(ingress && { "x-ports": [buildHttpSpec(null, APP_PORT, "https")] }),
            },
        },
    });
}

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
    const doc = parseComposeDocument(compose);

    for (const [name, image] of Object.entries(images)) {
        const node = doc.getIn(["services", name], true);

        // A service other services alias or merge keeps its map; this one only overrides it.
        const service = YAML.isMap(node) && !node.anchor ? node : new YAML.YAMLMap(doc.schema);

        if (service !== node) {
            service.set("<<", node);
            doc.setIn(["services", name], service);
        }

        // Left in place when merged in, where Uncloud ignores it next to an image.
        service.delete("build");
        // The image is only on the machines, so pulling it could never work.
        service.set("image", image);
        service.set("pull_policy", "never");
    }

    return String(doc);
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

/** Whether any service has a `build` section. Its `pull_policy`, maybe a variable, says if it's used. */
export function mayBuild(compose: string) {
    const { services } = composeConfig(compose);

    return Object.values(isObject(services) ? services : {}).some(
        (service) => isObject(service) && Boolean(service.build),
    );
}
