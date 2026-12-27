// Ported from clowder-old's src/lib/server/deployments/deployment-compose.ts:
// only the formatting/prefixing core, shared by previews and deployment workers.

import YAML, { isAlias, isMap, isNode, isScalar, isSeq, YAMLMap } from "yaml";
import type { Node } from "yaml";
import { parseComposeDocument } from "./compose-document";
import { isObject, isString } from "./guards";
import { posix } from "node:path";
import { parseAllAssignments, parseEnv } from "@clowder/config/env-lines";
import { parseIngressComposeWith } from "./ingress";
import { referenceResourceId, VARIABLE_REFERENCE } from "@clowder/config/variable-reference";

export interface FormattedCompose {
    serviceCount: number;
    serviceNames: string[];
    yaml: string;
}

/**
 * Deployment prefix for a resource compose spec: its stored slug, e.g. `seafile-k3f9x2-web`.
 * Unique, so Uncloud treats each resource's services and volumes as distinct, and fixed, so
 * renames and moves keep them. Returns undefined when the resource opted out via
 * `settings.prefixNames === false`.
 */
export function resourceComposePrefix(resource: {
    slug: string;
    settings: unknown;
}): string | undefined {
    if (isObject(resource.settings) && resource.settings.prefixNames === false) {
        return undefined;
    }

    return resource.slug;
}

/** The `<SERVICE>` part of a service's built-in variables, like `WEB_APP` for `web-app`. */
export const serviceVariable = (name: string): string =>
    name.toUpperCase().replaceAll(/[^A-Z0-9_]/gu, "_");

export const prefixName = (name: string, prefix?: string): string => {
    if (!prefix) {
        return name;
    }

    return `${prefix}-${name}`;
};

/**
 * Fails like Uncloud's `ValidateServiceName` would, but before anything is built and naming the
 * service as written: deployed names are lowercase DNS labels, never `m` or a 32-hex service id.
 * Names in `reserved` belong to Clowder's own services, which a deploy would take over.
 */
export function assertServiceNames(
    compose: string,
    prefix?: string,
    reserved: ReadonlySet<string> = new Set(),
) {
    const config: unknown = YAML.parse(compose, { merge: true, maxAliasCount: 100 });

    if (!isObject(config) || !isObject(config.services)) return;

    for (const name of Object.keys(config.services)) {
        const deployed = prefixName(name, prefix);

        if (
            !/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u.test(deployed) ||
            deployed === "m" ||
            /^[0-9a-f]{32}$/u.test(deployed)
        )
            throw new ComposeVariableError(
                `Service name "${name}" can't be deployed as "${deployed}": use lowercase letters, digits and dashes, starting and ending with a letter or digit${prefix ? `, and at most ${62 - prefix.length} characters` : ", at most 63 characters"}.`,
            );

        if (reserved.has(deployed))
            throw new ComposeVariableError(
                `Service name "${name}" can't be deployed as "${deployed}": Clowder runs its own service by that name on this cluster.`,
            );
    }
}

/** Uncloud's cluster DNS name for a Compose service, reachable from every other service. */
export const internalHostname = (name: string, prefix?: string): string =>
    `${prefixName(name, prefix)}.internal`;

const isNamedVolumeSource = (source: string): boolean => {
    // A `${VAR}` source is unknown until interpolated; deploys interpolate before formatting.
    if (source === "" || source.includes("$")) {
        return false;
    }

    if (
        source.startsWith("/") ||
        source.startsWith("./") ||
        source.startsWith("../") ||
        source.startsWith("~")
    ) {
        return false;
    }

    return !/^[A-Za-z]:[\\/]/u.test(source);
};

type Rename = (name: string) => string;

const prefixShortVolumeSpec = (spec: string, rename: Rename): string => {
    const separatorIndex = spec.indexOf(":");

    if (separatorIndex <= 0) {
        return spec;
    }

    const source = spec.slice(0, separatorIndex);

    if (!isNamedVolumeSource(source)) {
        return spec;
    }

    return `${rename(source)}${spec.slice(separatorIndex)}`;
};

const prefixVolumeMount = (node: Node, rename: Rename): void => {
    if (isScalar(node) && isString(node.value)) {
        node.value = prefixShortVolumeSpec(node.value, rename);

        return;
    }

    if (!isMap(node)) {
        return;
    }

    const type = node.get("type");

    if (
        type === "bind" ||
        type === "tmpfs" ||
        type === "npipe" ||
        type === "cluster" ||
        type === "image"
    ) {
        return;
    }

    const source = node.get("source", true);

    if (isScalar(source) && isString(source.value) && isNamedVolumeSource(source.value)) {
        source.value = rename(source.value);
    }
};

const prefixServiceVolumes = (service: YAMLMap, rename: Rename): void => {
    const volumes = service.get("volumes", true);

    if (isSeq(volumes)) {
        for (const item of volumes.items) {
            if (isNode(item)) prefixVolumeMount(item, rename);
        }

        return;
    }

    if (isNode(volumes)) prefixVolumeMount(volumes, rename);
};

const prefixTopLevelNames = (entries: YAMLMap, rename: Rename): void => {
    for (const pair of entries.items) {
        if (!isScalar(pair.key) || !isString(pair.key.value)) {
            continue;
        }

        pair.key.value = rename(pair.key.value);
    }
};

const prefixServiceConfigs = (service: YAMLMap, rename: Rename): void => {
    const configs = service.get("configs", true);

    if (configs === undefined || configs === null) {
        return;
    }

    if (isSeq(configs)) {
        for (const item of configs.items) {
            if (isScalar(item) && isString(item.value)) {
                item.value = rename(item.value);
                continue;
            }

            if (isMap(item)) {
                const source = item.get("source", true);

                if (isScalar(source) && isString(source.value)) {
                    source.value = rename(source.value);
                }

                continue;
            }

            throw new Error("Invalid configs entry");
        }

        return;
    }

    if (isScalar(configs) && isString(configs.value)) {
        configs.value = rename(configs.value);

        return;
    }

    if (isMap(configs)) {
        const source = configs.get("source", true);

        if (isScalar(source) && isString(source.value)) {
            source.value = rename(source.value);
        }

        return;
    }

    throw new Error("Invalid configs entry");
};

const prefixColonRef = (value: string, rename: Rename): string => {
    const separatorIndex = value.indexOf(":");

    if (separatorIndex === -1) {
        return rename(value);
    }

    return `${rename(value.slice(0, separatorIndex))}${value.slice(separatorIndex)}`;
};

const prefixServiceLinks = (service: YAMLMap, rename: Rename): void => {
    const links = service.get("links", true);

    if (!isSeq(links)) {
        return;
    }

    for (const item of links.items) {
        if (isScalar(item) && isString(item.value)) {
            item.value = prefixColonRef(item.value, rename);
        }
    }
};

const prefixServiceExtends = (service: YAMLMap, rename: Rename): void => {
    const extendsNode = service.get("extends", true);

    if (!isMap(extendsNode)) {
        return;
    }

    const target = extendsNode.get("service", true);

    if (isScalar(target) && isString(target.value)) {
        target.value = rename(target.value);
    }
};

const prefixServiceVolumesFrom = (service: YAMLMap, rename: Rename): void => {
    const volumesFrom = service.get("volumes_from", true);

    if (!isSeq(volumesFrom)) {
        return;
    }

    for (const item of volumesFrom.items) {
        // `container:<name>` names a container, not a service of this file.
        if (isScalar(item) && isString(item.value) && !item.value.startsWith("container:")) {
            item.value = prefixColonRef(item.value, rename);
        }
    }
};

const NETWORK_MODE_SERVICE_PREFIX = "service:";

const prefixServiceNetworkMode = (service: YAMLMap, rename: Rename): void => {
    const mode = service.get("network_mode", true);

    if (!isScalar(mode) || !isString(mode.value)) {
        return;
    }

    if (mode.value.startsWith(NETWORK_MODE_SERVICE_PREFIX)) {
        mode.value = `${NETWORK_MODE_SERVICE_PREFIX}${rename(mode.value.slice(NETWORK_MODE_SERVICE_PREFIX.length))}`;
    }
};

const prefixServiceSecrets = (service: YAMLMap, rename: Rename): void => {
    const secrets = service.get("secrets", true);

    if (secrets === undefined || secrets === null) {
        return;
    }

    if (isSeq(secrets)) {
        for (const item of secrets.items) {
            if (isScalar(item) && isString(item.value)) {
                item.value = rename(item.value);
                continue;
            }

            if (isMap(item)) {
                const source = item.get("source", true);

                if (isScalar(source) && isString(source.value)) {
                    source.value = rename(source.value);
                }

                continue;
            }

            throw new Error("Invalid secrets entry");
        }

        return;
    }

    if (isScalar(secrets) && isString(secrets.value)) {
        secrets.value = rename(secrets.value);

        return;
    }

    if (isMap(secrets)) {
        const source = secrets.get("source", true);

        if (isScalar(source) && isString(source.value)) {
            source.value = rename(source.value);
        }

        return;
    }

    throw new Error("Invalid secrets entry");
};

const prefixDependsOn = (service: YAMLMap, rename: Rename): void => {
    const dependsOn = service.get("depends_on", true);

    if (isSeq(dependsOn)) {
        for (const item of dependsOn.items) {
            if (isScalar(item) && isString(item.value)) {
                item.value = rename(item.value);
            }
        }

        return;
    }

    if (isMap(dependsOn)) {
        for (const pair of dependsOn.items) {
            if (isScalar(pair.key) && isString(pair.key.value)) {
                pair.key.value = rename(pair.key.value);
            }
        }
    }
};

export const CADDY_UPSTREAMS_SERVICE = /(?<open>\{\{\s*upstreams\s+")(?<name>[^"]+)(?<close>")/gu;

// Only this file's services: another resource's service is named through a variable.
const prefixCaddyUpstreams = (
    service: YAMLMap,
    rename: Rename,
    serviceNames: ReadonlySet<string>,
): void => {
    const caddy = service.get("x-caddy", true);

    if (!isScalar(caddy) || !isString(caddy.value)) {
        return;
    }

    caddy.value = caddy.value.replace(
        CADDY_UPSTREAMS_SERVICE,
        (match, open: string, name: string, close: string) =>
            serviceNames.has(name) ? `${open}${rename(name)}${close}` : match,
    );
};

const prefixServiceFragment = (
    service: YAMLMap,
    rename: Rename,
    serviceNames: ReadonlySet<string>,
): void => {
    prefixServiceVolumes(service, rename);
    prefixServiceConfigs(service, rename);
    prefixServiceSecrets(service, rename);
    prefixDependsOn(service, rename);
    prefixServiceLinks(service, rename);
    prefixServiceExtends(service, rename);
    prefixServiceVolumesFrom(service, rename);
    prefixServiceNetworkMode(service, rename);
    prefixCaddyUpstreams(service, rename, serviceNames);
};

/**
 * Prefix service-style references inside YAML anchors and maps merged into services
 * (e.g. `x-base: &base` + `<<: *base`, or `<<: { ... }`). Anchors are resolved
 * precisely through their aliases so unrelated `x-*` extensions are untouched.
 */
const prefixMergedAnchors = (
    doc: ReturnType<typeof YAML.parseDocument>,
    serviceMap: YAMLMap,
    rename: Rename,
    serviceNames: ReadonlySet<string>,
): void => {
    // Maps, not anchor names: a map can be reached through an alias and written inline under `<<`.
    const seen = new Set<Node>();

    // A service merged into another (`b: { <<: *a }`) was already renamed as a service.
    const services = new Set(serviceMap.items.map((pair) => pair.value));

    const collectMergeAliases = (node: Node): void => {
        const target = isAlias(node) ? node.resolve(doc) : node;

        if (isSeq(target)) {
            for (const item of target.items) {
                if (isNode(item)) collectMergeAliases(item);
            }

            return;
        }

        if (!isMap(target) || seen.has(target)) return;

        seen.add(target);

        if (!services.has(target)) prefixServiceFragment(target, rename, serviceNames);
        const merged = target.get("<<", true);

        if (isNode(merged)) collectMergeAliases(merged);
    };

    for (const pair of serviceMap.items) {
        if (isMap(pair.value)) {
            const merged = pair.value.get("<<", true);

            if (isNode(merged)) collectMergeAliases(merged);
        }
    }
};

/**
 * Rewrite a single environment value so inter-service references keep working
 * after prefixing. Only exact matches are rewritten: a value that is exactly
 * a service name (or `<service>.internal`), or a URL whose authority host is
 * one of those values. Substrings, external hosts, ports, paths, and
 * credentials are left byte-identical.
 * Moving services between resources uses it to turn hostnames into references; deploys never
 * rewrite environment values, which reach the container exactly as written.
 */
export const rewriteComposeHostname = (
    value: string,
    serviceNames: ReadonlySet<string>,
    rename: Rename,
): string => {
    if (serviceNames.has(value)) {
        return rename(value);
    }

    if (value.endsWith(".internal") && serviceNames.has(value.slice(0, -".internal".length))) {
        return `${rename(value.slice(0, -".internal".length))}.internal`;
    }

    const schemeIndex = value.indexOf("://");

    if (schemeIndex === -1) {
        return value;
    }

    const authorityStart = schemeIndex + "://".length;
    let authorityEnd = value.length;

    for (const end of ["/", "?", "#"]) {
        const index = value.indexOf(end, authorityStart);

        if (index !== -1) {
            authorityEnd = Math.min(authorityEnd, index);
        }
    }

    const authority = value.slice(authorityStart, authorityEnd);
    const atIndex = authority.lastIndexOf("@");
    const hostWithPort = atIndex === -1 ? authority : authority.slice(atIndex + 1);

    // Service names never contain ":" or brackets; strip a :port suffix but
    // leave [ipv6] literals alone (they can never match a service name).
    let host = hostWithPort;

    if (!host.startsWith("[") && host.includes(":")) {
        host = host.slice(0, host.indexOf(":"));
    }

    const internalSuffix = host.endsWith(".internal") ? ".internal" : "";
    const serviceHost = internalSuffix ? host.slice(0, -internalSuffix.length) : host;

    if (!serviceNames.has(serviceHost)) {
        return value;
    }

    const hostStart = authorityStart + atIndex + 1 + hostWithPort.indexOf(host);

    return `${value.slice(0, hostStart)}${rename(serviceHost)}${internalSuffix}${value.slice(hostStart + host.length)}`;
};

function transformComposeNames(compose: string, rename: Rename): FormattedCompose {
    const doc = parseComposeDocument(compose);

    if (doc.errors.length > 0) {
        throw new Error("Invalid compose YAML");
    }

    const serviceMap = doc.get("services", true);

    if (!isMap(serviceMap)) {
        throw new Error('Compose must contain a "services" map');
    }

    // Collect raw names first: environment values are matched against this
    // set, so it must be complete before any renaming happens.
    const rawNames = new Set<string>();

    for (const pair of serviceMap.items) {
        if (!isScalar(pair.key) || !isString(pair.key.value)) {
            throw new Error("Invalid service name");
        }

        rawNames.add(pair.key.value);
    }

    const serviceNames: string[] = [];

    for (const pair of serviceMap.items) {
        if (!isScalar(pair.key) || !isString(pair.key.value)) {
            throw new Error("Invalid service name");
        }

        const serviceName = rename(pair.key.value);
        pair.key.value = serviceName;
        serviceNames.push(serviceName);

        if (isMap(pair.value)) {
            prefixServiceFragment(pair.value, rename, rawNames);
        }
    }

    prefixMergedAnchors(doc, serviceMap, rename, rawNames);

    for (const key of ["volumes", "configs", "secrets"]) {
        const entries = doc.get(key, true);

        if (isMap(entries)) prefixTopLevelNames(entries, rename);
    }

    return {
        serviceCount: serviceNames.length,
        serviceNames,
        yaml: doc.toString(),
    };
}

export function formatComposeFile(compose: string, prefix?: string): FormattedCompose {
    return transformComposeNames(compose, (name) => prefixName(name, prefix));
}

/**
 * A resource's Variables. Throws when they can't be decrypted, so they're never taken for empty.
 * Raw SQL reads settings encrypted: they go through `decryptResourceSettings` first.
 */
export function resourceEnv(resource: { settings: unknown }): string {
    if (hasUnreadableEnv(resource)) throw new UnreadableVariablesError();

    return isObject(resource.settings) && isString(resource.settings.env)
        ? resource.settings.env
        : "";
}

/** Whether a resource's Variables are stored but can't be decrypted. */
export const hasUnreadableEnv = ({ settings }: { settings: unknown }) =>
    isObject(settings) && isObject(settings.env) && isString(settings.env.unreadable);

/** For what only shows or searches Variables, where unreadable ones may count as empty. */
export function resourceEnvOrEmpty(resource: { settings: unknown }) {
    try {
        return resourceEnv(resource);
    } catch {
        return "";
    }
}

// Uncloud reads `configs.*.file` next to a temporary copy of the Compose file, so relative
// paths never resolve. Git-backed resources ship those files with each deployment instead.
function relativeConfigFiles(doc: YAML.Document) {
    const configs = doc.get("configs", true);

    if (!isMap(configs)) return [];

    return configs.items.flatMap(({ value: config }) => {
        const file = isMap(config) ? config.get("file", true) : undefined;

        return isMap(config) &&
            isScalar(file) &&
            isString(file.value) &&
            !posix.isAbsolute(file.value)
            ? [{ config, file: file.value }]
            : [];
    });
}

/** Relative `configs.*.file` paths, as written in the Compose file. */
export function composeConfigFiles(compose: string): string[] {
    return relativeConfigFiles(parseComposeDocument(compose)).map(({ file }) => file);
}

/**
 * Replaces each relative `configs.*.file` that has an entry in `files` with inline `content`.
 * Run it after `interpolateCompose`: `$` is escaped so file contents (nginx `$host`) stay literal.
 */
export function inlineComposeConfigs(compose: string, files: Record<string, string>): string {
    const doc = parseComposeDocument(compose);
    let inlined = false;

    for (const { config, file } of relativeConfigFiles(doc)) {
        if (!Object.hasOwn(files, file)) continue;
        config.delete("file");
        config.set(
            "content",
            (files[file] ?? "").replaceAll("$", () => "$$"),
        );
        inlined = true;
    }

    return inlined ? doc.toString() : compose;
}

export class ComposeVariableError extends Error {}

export class UnreadableVariablesError extends ComposeVariableError {
    constructor() {
        super(
            "The Variables can't be decrypted. Restore the APP_SECRET they were saved with, or replace them on the Variables page.",
        );
    }
}

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*/u;

/** Resolved reference values keyed by `<resourceId>.<KEY>`. */
export type VariableReferences = Record<string, string>;

/**
 * Compose-spec interpolation of `$VAR`, `${VAR}`, and `${VAR[:]-|?|+...}` in YAML values.
 * Output keeps `$` escaped as `$$`, so Uncloud's own interpolation pass is a no-op
 * and never falls back to the sidecar's process environment.
 */
export function interpolateCompose(
    compose: string,
    envText: string,
    prefix?: string,
    domain?: string,
    references?: VariableReferences,
    identity?: ResourceIdentity,
): string {
    const doc = parseComposeDocument(compose);

    const { env, expand, names, system } = composeEnvironment(
        doc,
        envText,
        prefix,
        domain,
        references,
        identity,
    );

    assertNoComposeReference(compose);

    YAML.visit(doc, {
        Scalar(key, node) {
            if (key !== "key" && isString(node.value)) node.value = expand(node.value);
        },
    });

    // The resolved Variables, without the built-ins: what a real `.env` file would hold.
    const variables: Record<string, string> = {};

    for (const name of names) {
        const value = env[name];

        if (value !== undefined) variables[name] = value;
    }

    inlineMergeLists(doc);
    inlineEnvFiles(doc, variables);

    // Every service gets the built-ins, after its own `environment` and the Variables.
    const builtIns = Object.fromEntries(system.map(({ key }) => [key, env[key] ?? ""]));
    const services = doc.get("services", true);

    if (isMap(services))
        for (const { value: service } of services.items)
            if (isMap(service)) mergeEnvironment(doc, service, builtIns, env);

    explicitPortProtocols(doc);

    return doc.toString();
}

/** Writes out `<<: *list`: the sidecar's YAML parser only takes a list of maps to merge inline. */
function inlineMergeLists(doc: YAML.Document) {
    YAML.visit(doc, {
        Pair(_, pair) {
            if (!isScalar(pair.key) || pair.key.value !== "<<" || !isAlias(pair.value)) return;

            const list = pair.value.resolve(doc);

            if (!isSeq(list)) return;

            // Copies, since an alias here could name an anchor that was reused further up.
            const inline = new YAML.YAMLSeq(doc.schema);

            inline.items = list.items.map((item) => {
                const source = isNode(item) ? resolvedNode(doc, item) : undefined;

                if (!isMap(source)) return item;

                const copy = new YAMLMap(doc.schema);

                for (const [key, value] of mergedEntries(doc, source)) {
                    const node = resolvedNode(doc, value);

                    copy.set(key, node ? anchorlessCopy(doc, node) : null);
                }

                return copy;
            });
            pair.value = inline;
        },
    });
}

/**
 * Uncloud publishes a bare `x-ports` port (`3000`, `:3000`) as TCP, which nothing serves. Clowder
 * treats it as HTTPS at `<service>.<cluster domain>`, so the deploy spells out `/https`.
 */
function explicitPortProtocols(doc: YAML.Document) {
    const services = doc.get("services", true);

    if (!isMap(services)) return;

    for (const { value: service } of services.items) {
        if (!isMap(service)) continue;

        // Read through anchors and `<<` merges like Uncloud does.
        const ports = resolvedNode(doc, mergedEntries(doc, service).get("x-ports"));

        if (!isSeq(ports)) continue;

        const items = ports.items.map((item) => {
            const node = isNode(item) ? resolvedNode(doc, item) : undefined;
            const port = isScalar(node) ? /^:?(\d+)$/u.exec(String(node.value).trim())?.[1] : null;

            return { node, port };
        });

        if (!items.some(({ port }) => port)) continue;

        const own = service.get("x-ports", true);

        // The service gets its own list, so anchored ports other places alias stay as written.
        if (isNode(own) && !isAlias(own)) detachAliases(doc, own);

        service.set(
            "x-ports",
            doc.createNode(
                items.map(({ node, port }) =>
                    port ? `${port}/https` : node ? anchorlessCopy(doc, node) : null,
                ),
            ),
        );
    }
}

/** Each service's image in an `interpolateCompose` result, as the cluster will pull it. */
export function composeImages(compose: string) {
    // Plain values, so `image: *alias` and `<<: *base` resolve as Uncloud reads them.
    const config: unknown = YAML.parse(compose, { merge: true, maxAliasCount: 100 });
    const images: Record<string, string> = {};

    if (!isObject(config) || !isObject(config.services)) return images;

    for (const [name, service] of Object.entries(config.services))
        if (isObject(service) && isString(service.image))
            images[name] = service.image.replaceAll("$$", "$");

    return images;
}

const RESOURCE_ENV_FILE = /^(?:\.\/)?\.env$/u;

/** A service's `env_file` entries: short form `- .env`, or long form `- path: .env` with an optional `required: false`. */
function envFiles(
    service: YAMLMap,
    /** The file it's from, for one that may still have aliases. */
    doc = new YAML.Document(),
) {
    const entries = resolvedNode(doc, mergedEntries(doc, service).get("env_file"));

    // An empty one loads nothing.
    if (entries === undefined || (isScalar(entries) && entries.value === null)) return [];

    return (isSeq(entries) ? entries.items : [entries]).map((item) => {
        const entry = isNode(item) ? resolvedNode(doc, item) : item;
        const path = isMap(entry) ? entry.get("path") : isScalar(entry) ? entry.value : entry;

        return {
            path: isString(path) ? path : String(path),
            required: !isMap(entry) || entry.get("required") !== false,
        };
    });
}

/** Removes `env_file` from a service and the maps merged into it. */
function dropEnvFiles(doc: YAML.Document, service: YAMLMap) {
    const entries = service.get("env_file", true);

    if (isNode(entries) && !isAlias(entries)) detachAliases(doc, entries);

    service.delete("env_file");

    const merged = service.get("<<", true);
    const sources = isNode(merged) ? resolvedNode(doc, merged) : undefined;

    for (const item of isSeq(sources) ? sources.items : [sources]) {
        const source = isNode(item) ? resolvedNode(doc, item) : undefined;

        if (isMap(source)) dropEnvFiles(doc, source);
    }
}

/** Whether a service reads the resource's Variables through `env_file: .env`, so it sees all of them. */
export function loadsResourceEnv(service: YAMLMap, doc?: YAML.Document) {
    return envFiles(service, doc).some(({ path }) => RESOURCE_ENV_FILE.test(path));
}

/** Whether it may, before interpolation: a path like `${ENV_FILE}` can turn out to be `.env`. */
export function mayLoadResourceEnv(service: YAMLMap) {
    return loadsResourceEnv(service) || envFiles(service).some(({ path }) => path.includes("$"));
}

/**
 * Whether a service gets every Variable as its environment: with `env_file: .env`, or as its
 * resource's `only` one, unless `x-clowder.variables: false` leaves it the ones it references.
 */
export function takesResourceEnv(
    service: YAMLMap,
    only: boolean,
    /** The file it's from, for one that may still have aliases. */
    doc = new YAML.Document(),
) {
    if (loadsResourceEnv(service, doc)) return true;

    const settings = resolvedNode(doc, mergedEntries(doc, service).get("x-clowder"));

    const variables = isMap(settings)
        ? resolvedNode(doc, mergedEntries(doc, settings).get("variables"))
        : undefined;

    return only && !(isScalar(variables) && variables.value === false);
}

/**
 * Uncloud loads Compose from a temporary directory with no `.env` beside it, so
 * `env_file: .env` (the resource's Variables) becomes plain `environment` entries.
 * A resource's only service gets them without it, like a Railway service.
 * Keys already in `environment` win, as in Compose. No other env file exists there.
 */
function inlineEnvFiles(doc: YAML.Document, variables: Record<string, string>) {
    const services = doc.get("services", true);

    if (!isMap(services)) return;

    const loading: YAMLMap[] = [];

    for (const { key, value: service } of services.items) {
        if (!isMap(service)) continue;

        const unreadable = envFiles(service, doc).find(
            ({ path, required }) => required && !RESOURCE_ENV_FILE.test(path),
        );

        if (unreadable)
            throw new ComposeVariableError(
                `Service ${String(key)} loads env_file ${unreadable.path}, which a deploy cannot read. Put those variables in the resource's Variables and use env_file: .env.`,
            );

        if (takesResourceEnv(service, services.items.length === 1, doc)) loading.push(service);
    }

    // Only now, since services can share one through an anchor.
    for (const { value: service } of services.items) if (isMap(service)) dropEnvFiles(doc, service);

    // The others first, while an environment they get from one of these doesn't hold the Variables yet.
    for (const { value: service } of services.items)
        if (isMap(service) && !loading.includes(service)) mergeEnvironment(doc, service, {});

    for (const service of loading) mergeEnvironment(doc, service, variables);
}

/** A map's entries as Compose reads them: `<<` merges resolved, under the map's own keys. */
export function mergedEntries(doc: YAML.Document, map: YAMLMap) {
    const entries = new Map<string, Node | null>();
    const merges: Node[] = [];

    for (const pair of map.items) {
        const key = String(isScalar(pair.key) ? pair.key.value : pair.key);

        if (key !== "<<") entries.set(key, isNode(pair.value) ? pair.value : null);
        else {
            const merge = isNode(pair.value) ? resolvedNode(doc, pair.value) : undefined;

            if (merge) merges.push(merge);
        }
    }

    // Within one `<<: [*a, *b]`, earlier sources win.
    for (const merge of merges)
        for (const item of isSeq(merge) ? merge.items : [merge]) {
            const source = isNode(item) ? resolvedNode(doc, item) : undefined;

            if (!isMap(source)) continue;

            for (const [key, value] of mergedEntries(doc, source))
                if (!entries.has(key)) entries.set(key, value);
        }

    return entries;
}

/**
 * Writes out every alias and `<<` merge, so edits to one part of the file never reach another
 * and nothing hides behind an anchor. Scalars keep how they were written. False, with the document
 * as it was, when it has an alias that leads nowhere, to itself, or to far too much.
 */
export function expandAliases(doc: YAML.Document) {
    try {
        // Fails on all three, before any of it is written out.
        JSON.stringify(doc.toJS({ maxAliasCount: 100 }));
    } catch {
        return false;
    }

    YAML.visit(doc, {
        Alias: (_, alias) => {
            const copy = alias.resolve(doc)?.clone();

            return isNode(copy) ? copy : undefined;
        },
    });

    YAML.visit(doc, {
        Node(_, node) {
            if (!isAlias(node)) node.anchor = undefined;

            if (!isMap(node) || !node.has("<<")) return;

            const merged = new YAMLMap<Node, Node | null>(doc.schema);

            for (const [key, value] of mergedEntries(doc, node))
                merged.set(doc.createNode(key), value);

            return merged;
        },
    });

    return true;
}

/** A plain copy of `node`: no anchors, nested aliases resolved. */
function anchorlessCopy(doc: YAML.Document, node: Node) {
    return doc.createNode(node.toJS(doc));
}

/**
 * Turns every alias of an anchor inside `node` into a copy of what it names, so `node` can be
 * replaced without leaving those aliases unresolved.
 */
function detachAliases(doc: YAML.Document, node: Node) {
    const anchored = new Set<Node>();

    YAML.visit(node, {
        Node(_, child) {
            if (child.anchor) anchored.add(child);
        },
    });

    if (anchored.size === 0) return;

    YAML.visit(doc, {
        Alias(_, alias) {
            const target = alias.resolve(doc);

            return target && anchored.has(target) ? anchorlessCopy(doc, target) : undefined;
        },
    });
}

export function resolvedNode(doc: YAML.Document, node: Node | null | undefined) {
    return isAlias(node) ? node.resolve(doc) : (node ?? undefined);
}

/**
 * Adds the Variables `environment` doesn't set. The service gets its own copy, since an
 * anchored or merged environment is shared with other services, and keys it gets that way
 * stay ahead of the Variables. A key without a value, like `- DATABASE_URL`, gets it from `known`.
 */
function mergeEnvironment(
    doc: YAML.Document,
    service: YAMLMap,
    variables: Record<string, string>,
    known: Record<string, string> = {},
) {
    // The document is already interpolated, so a literal `$` stays escaped as `$$`.
    const escape = (value: string) => value.replaceAll("$", "$$$$");
    const passed = (name: string) => (Object.hasOwn(known, name) ? known[name] : undefined);
    const environment = resolvedNode(doc, mergedEntries(doc, service).get("environment"));
    const own = service.get("environment", true);

    // The service's own environment is replaced below, taking any anchor it defines with it.
    if (isNode(own) && !isAlias(own)) detachAliases(doc, own);

    if (isSeq(environment)) {
        const lines = environment.items.flatMap((item) => {
            const node = isNode(item) ? resolvedNode(doc, item) : undefined;

            if (!isScalar(node)) return [];

            const line = String(node.value);
            const value = passed(line);

            return [value === undefined ? line : `${line}=${escape(value)}`];
        });

        const defined = new Set(lines.map((line) => line.split("=", 1)[0]));

        for (const [name, value] of Object.entries(variables))
            if (!defined.has(name)) lines.push(`${name}=${escape(value)}`);

        service.set("environment", doc.createNode(lines));

        return;
    }

    const map = new YAMLMap();

    if (isMap(environment))
        for (const [name, value] of mergedEntries(doc, environment)) {
            const node = resolvedNode(doc, value);

            const text = passed(name);

            if (isScalar(node) && node.value !== null) map.set(name, anchorlessCopy(doc, node));
            else map.set(name, text === undefined ? null : doc.createNode(escape(text)));
        }

    for (const [name, value] of Object.entries(variables))
        if (!map.has(name)) map.set(name, doc.createNode(escape(value)));

    service.set("environment", map);
}

/**
 * References belong in Variables; one written in Compose (not in a comment) would deploy as
 * literal text. Only real resource ids count here, so templating such as
 * `{{ $labels.instance }}` in configs keeps working.
 */
export function assertNoComposeReference(compose: string) {
    let found: string | undefined;

    YAML.visit(parseComposeDocument(compose), {
        Scalar(_, node) {
            if (!isString(node.value)) return;

            for (const [reference, id = ""] of node.value.matchAll(VARIABLE_REFERENCE))
                if (referenceResourceId(id)) found ??= reference;

            if (found) return YAML.visit.BREAK;
        },
    });

    if (found)
        throw new ComposeVariableError(
            `Variable references only work in the resource's Variables, not in Compose: ${found}. Add NAME=${found} to Variables and use \${NAME} in Compose.`,
        );
}

/**
 * What services set in Compose `environment`, interpolated like a deploy. When two services
 * set the same key, the first service in the file wins. `only` limits it to one service.
 */
export function composeServiceVariables(
    compose: string,
    envText: string,
    prefix?: string,
    domain?: string,
    references?: VariableReferences,
    identity?: ResourceIdentity,
    only?: string,
) {
    const doc = parseComposeDocument(
        interpolateCompose(compose, envText, prefix, domain, references, identity),
    );

    const services = doc.get("services", true);
    const variables: Record<string, string> = {};

    if (!isMap(services)) return variables;

    for (const { key, value: service } of services.items) {
        if (!isMap(service)) continue;

        if (only !== undefined && String(isScalar(key) ? key.value : key) !== only) continue;

        const environment = resolvedNode(doc, mergedEntries(doc, service).get("environment"));
        let entries: [string, string][] = [];

        if (isSeq(environment))
            entries = environment.items.flatMap((item) => {
                const node = isNode(item) ? resolvedNode(doc, item) : undefined;
                const line = isScalar(node) ? String(node.value) : "";
                const split = line.indexOf("=");

                // Bare `KEY` entries pass a host variable through and have no value here.
                return split === -1 ? [] : [[line.slice(0, split), line.slice(split + 1)]];
            });
        else if (isMap(environment))
            entries = [...mergedEntries(doc, environment)].flatMap(([name, value]) => {
                const node = resolvedNode(doc, value);

                return isScalar(node) && node.value !== null ? [[name, String(node.value)]] : [];
            });

        // Interpolated output keeps `$` escaped as `$$`.
        for (const [name, value] of entries) variables[name] ??= value.replaceAll("$$", "$");
    }

    return variables;
}

/** Every variable a resource's Compose sees: built-ins plus its resolved `.env`. */
export function composeVariables(
    compose: string,
    envText: string,
    prefix?: string,
    domain?: string,
    references?: VariableReferences,
    identity?: ResourceIdentity,
): Record<string, string> {
    return composeEnvironment(
        parseComposeDocument(compose),
        envText,
        prefix,
        domain,
        references,
        identity,
    ).env;
}

/** The project and resource a Compose file belongs to, for the `CLOWDER_PROJECT_*` / `CLOWDER_RESOURCE_*` built-ins. */
export type ResourceIdentity = {
    projectId: string;
    projectName: string;
    resourceId: string;
    resourceName: string;
};

/** A built-in variable, like Railway's "variables added by Railway". */
export type SystemVariable = {
    key: string;
    value: string;
    description: string;
};

/** The built-ins a resource's Compose sees, with the values a deploy would use. */
export function composeSystemVariables(
    compose: string,
    envText: string,
    prefix?: string,
    domain?: string,
    identity?: ResourceIdentity,
    references?: VariableReferences,
): SystemVariable[] {
    return composeEnvironment(
        parseComposeDocument(compose),
        envText,
        prefix,
        domain,
        references,
        identity,
    ).system;
}

/**
 * Clowder's counterpart of Railway's provided variables. Service-scoped ones are per
 * Compose service (`<SERVICE>_...`), since a resource can run several.
 */
function systemVariables(
    doc: YAML.Document,
    prefix: string | undefined,
    domain: string | undefined,
    identity: ResourceIdentity | undefined,
    hostnames: Map<string, string>,
): SystemVariable[] {
    const variables: SystemVariable[] = [
        {
            key: "CLOWDER_PREFIX",
            value: prefix ?? "",
            description:
                "Prefix of this resource's service, network and volume names; empty when prefixing is off.",
        },
    ];

    if (domain)
        variables.push({
            key: "CLOWDER_DOMAIN",
            value: domain,
            description: "The cluster's domain, for building public hostnames.",
        });

    if (identity)
        variables.push(
            {
                key: "CLOWDER_PROJECT_NAME",
                value: identity.projectName,
                description: "The project name the resource belongs to.",
            },
            {
                key: "CLOWDER_PROJECT_ID",
                value: identity.projectId,
                description: "The project ID the resource belongs to.",
            },
            {
                key: "CLOWDER_RESOURCE_NAME",
                value: identity.resourceName,
                description: "The resource name.",
            },
            {
                key: "CLOWDER_RESOURCE_ID",
                value: identity.resourceId,
                description: "The resource ID.",
            },
        );

    const services = doc.get("services", true);

    if (isMap(services))
        for (const { key } of services.items)
            if (isScalar(key) && isString(key.value)) {
                const variable = serviceVariable(key.value);
                const name = prefixName(key.value, prefix);
                const hostname = hostnames.get(key.value);

                variables.push(
                    {
                        key: `${variable}_SERVICE_NAME`,
                        value: name,
                        description: `The deployed name of the ${key.value} service.`,
                    },
                    {
                        key: `${variable}_INTERNAL_HOST`,
                        value: internalHostname(key.value, prefix),
                        description: `The private DNS name of the ${key.value} service.`,
                    },
                );

                if (hostname)
                    variables.push({
                        key: `${variable}_PUBLIC_DOMAIN`,
                        value: hostname,
                        description: `The public domain of the ${key.value} service, from its x-ports.`,
                    });
            }

    // `web-app` and `web_app` share `WEB_APP_*`; the first service keeps the name.
    const seen = new Set<string>();

    return variables.filter((variable) => {
        if (seen.has(variable.key)) return false;

        seen.add(variable.key);

        return true;
    });
}

/**
 * Built-ins from `systemVariables`, each overridable by a same-named user variable.
 * Without `references`, `{{ ... }}` reference text is kept as-is.
 */
function composeEnvironment(
    doc: YAML.Document,
    envText: string,
    prefix?: string,
    domain?: string,
    references?: VariableReferences,
    identity?: ResourceIdentity,
) {
    if (doc.errors.length > 0) throw new Error("Invalid compose YAML");

    let system = systemVariables(doc, prefix, domain, identity, new Map());
    let env: Record<string, string> = {};

    const expand = (text: string): string => {
        let out = "";

        for (let i = 0; i < text.length;) {
            const char = text[i]!;

            if (char !== "$") {
                out += char;
                i++;
                continue;
            }

            const next = text[i + 1];

            if (next === "$") {
                out += "$$";
                i += 2;
                continue;
            }

            if (next !== "{") {
                const name = VARIABLE.exec(text.slice(i + 1))?.[0];

                out += name ? (env[name] ?? "").replaceAll("$", "$$$$") : "$$";
                i += 1 + (name?.length ?? 0);
                continue;
            }

            // Find the matching brace; nested `${...}` may appear in defaults.
            let depth = 1;
            let end = i + 2;

            for (; end < text.length && depth > 0; end++) {
                if (text[end] === "$" && text[end + 1] === "$") end++;
                else if (text[end] === "$" && text[end + 1] === "{") {
                    depth++;
                    end++;
                } else if (text[end] === "}") depth--;
            }

            if (depth > 0) throw new ComposeVariableError(`Invalid interpolation format: ${text}`);

            const body = text.slice(i + 2, end - 1);
            const name = VARIABLE.exec(body)?.[0];

            if (!name) throw new ComposeVariableError(`Invalid interpolation format: ${text}`);

            const rest = body.slice(name.length);
            const colon = rest.startsWith(":");
            const op = rest[colon ? 1 : 0];
            const arg = rest.slice(colon ? 2 : 1);
            const value = env[name];
            const present = colon ? !!value : value !== undefined;
            const escaped = (value ?? "").replaceAll("$", "$$$$");

            if (rest === "") out += escaped;
            else if (op === "-") out += present ? escaped : expand(arg);
            else if (op === "+") out += present ? expand(arg) : "";
            else if (op === "?") {
                if (!present)
                    throw new ComposeVariableError(
                        `Required variable ${name} is missing a value${arg ? `: ${arg}` : ""}. Set it in the resource's Variables.`,
                    );
                out += escaped;
            } else throw new ComposeVariableError(`Invalid interpolation format: ${text}`);

            i = end;
        }

        return out;
    };

    // Referenced values are literal, so `$` is escaped before `expand` sees it.
    const substitute = (value: string) =>
        references
            ? value.replaceAll(VARIABLE_REFERENCE, (reference, id: string, key: string) => {
                  const resolved = references[`${referenceResourceId(id)}.${key}`];

                  if (resolved === undefined)
                      throw new ComposeVariableError(`Unresolved variable reference ${reference}.`);

                  return resolved.replaceAll("$", "$$$$");
              })
            : value;

    // Like Compose, .env values may reference variables defined above them.
    const values = parseEnv(envText);

    const fileOrder = parseAllAssignments(envText);

    // Like Compose, single-quoted values are literal; parseEnv drops the quotes, so the last
    // assignment of each key decides.
    const literal = new Map(fileOrder.map(({ key, quote }) => [key, quote === "'"]));
    const names = [...literal.keys()];

    // A lenient pass skips values that fail, e.g. `${WEB_PUBLIC_DOMAIN:?}` before domains are known.
    const resolve = (strict: boolean) => {
        env = Object.fromEntries(system.map((variable) => [variable.key, variable.value]));

        for (const name of names)
            if (values[name] !== undefined && literal.get(name)) env[name] = values[name];
            else if (values[name] !== undefined)
                try {
                    env[name] = expand(substitute(values[name])).replaceAll("$$", "$");
                } catch (error) {
                    if (strict || !(error instanceof ComposeVariableError)) throw error;
                }
    };

    resolve(false);

    // x-ports hostnames are often built from Variables, so public domains are only known
    // after one pass. The strict second pass lets Variables use `${<SERVICE>_PUBLIC_DOMAIN}` too.
    const hostnames = new Map<string, string>();

    try {
        for (const entry of parseIngressComposeWith(doc.toString(), (name) => env[name]).entries)
            if (entry.kind === "http" && entry.hostname && !hostnames.has(entry.service))
                hostnames.set(entry.service, entry.hostname);
    } catch {
        // Public domains are best effort; the deploy reports Compose problems itself.
    }

    system = systemVariables(doc, prefix, domain, identity, hostnames);
    resolve(true);

    return { env, expand, names, system };
}

/** Undo only the transformations made by formatComposeFile; keep user YAML intact. */
export function unformatComposeFile(compose: string, prefix?: string): string {
    const separator = prefix ? `${prefix}-` : undefined;

    const result = transformComposeNames(compose, (name) =>
        separator && name.startsWith(separator) ? name.slice(separator.length) : name,
    );

    // A redeploy may introduce two names that collapse to the same unprefixed key.
    if (parseComposeDocument(result.yaml).errors.length > 0) {
        throw new Error("Compose names collide after removing the Clowder prefix");
    }

    return result.yaml;
}
