import { SANDBOX_DATA, sandboxServiceName } from "@clowder/db/sandboxes";
import { interpolateCompose } from "@clowder/uncloud/compose";
import { parseIngressCompose } from "@clowder/uncloud/ingress";
import { parseEnv } from "@clowder/config/env-lines";
import { referenceResourceId, VARIABLE_REFERENCE } from "@clowder/config/variable-reference";
import { referencedResourceIds, referenceEnv } from "@clowder/workflows/references";
import * as v from "valibot";
import YAML from "yaml";

import {
    hasUnreadableEnv,
    internalHostname,
    resourceComposePrefix,
    resourceEnv,
    resourceEnvOrEmpty,
} from "@clowder/uncloud/compose";
import { stagedPulls } from "@clowder/uncloud/compose-images";
import { composeConfigs, type GraphConfig } from "@clowder/uncloud/compose-configs";
import { NAMED_VOLUME, volumeMounts } from "@clowder/uncloud/compose-volumes";
import { environmentNamespace, WORKLOAD_KINDS } from "@clowder/kubernetes/manifests";
import { manifestVolumes } from "@clowder/kubernetes/documents";
import { manifestServices } from "@clowder/kubernetes/services";
import { importedWorkload } from "@clowder/kubernetes/workloads";
import { HIDDEN_VALUE, hideHost } from "./secrets";
import { isObject } from "@clowder/uncloud/guards";
import type { Template } from "./templates";

const volumeSchema = v.union([
    v.pipe(
        v.string(),
        v.transform((volume) => {
            const [source = ""] = volume.split(":");

            // A single segment is an anonymous volume's container path.
            if (!volume.includes(":")) return [];

            return [{ type: NAMED_VOLUME.test(source) ? "volume" : "bind", source }];
        }),
    ),
    v.pipe(
        v.object({ type: v.optional(v.string(), "volume"), source: v.optional(v.string()) }),
        v.transform(({ type, source }) => (source ? [{ type, source }] : [])),
    ),
]);

const serviceSchema = v.nullish(
    v.object({
        // Display only: `${VAR:-default}` shows its default, so `${DB_IMAGE:-mariadb}` reads as mariadb.
        image: v.optional(
            v.pipe(
                v.string(),
                v.transform((image) =>
                    image.replaceAll(/\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}/gu, "$1"),
                ),
            ),
        ),
        // `depends_on` is either a list of names or a map of name to condition.
        depends_on: v.optional(
            v.union([
                v.array(v.string()),
                v.pipe(v.record(v.string(), v.unknown()), v.transform(Object.keys)),
            ]),
            [],
        ),
        volumes: v.optional(v.array(volumeSchema), []),
        // Interpolated replicas come back as strings; anything unreadable counts as one.
        deploy: v.nullish(
            v.object({
                replicas: v.fallback(
                    v.optional(
                        v.pipe(
                            v.union([v.number(), v.pipe(v.string(), v.transform(Number))]),
                            v.integer(),
                            v.minValue(0),
                        ),
                        1,
                    ),
                    1,
                ),
            }),
        ),
    }),
);

const composeSchema = v.object({
    services: v.record(v.string(), serviceSchema),
    volumes: v.nullish(v.record(v.string(), v.unknown())),
});

export type GraphVolume = {
    name: string;
    /** Services that mount it; none once they are removed or disconnected, but it stays declared. */
    services: string[];
    /** Where each of them mounts it. */
    mounts: { service: string; target: string }[];
};

export type GraphService = {
    name: string;
    image: string | undefined;
    /** In the draft but not in the deployed spec, e.g. just moved here. */
    isNew: boolean;
    /** App id of the bundled template whose logo fits this image. */
    template: string | undefined;
    /** Public HTTP hostnames from `x-ports`, shown under the name like Railway's domains. */
    domains: string[];
    /** Cluster DNS name of the deployed service; null until it is deployed. */
    internalHostname: string | null;
    dependsOn: string[];
    volumes: string[];
    /** Host paths bind-mounted into the service, like `/mnt/storage`. */
    binds: string[];
    configs: string[];
    /** Compose `deploy.replicas` or a workload's `spec.replicas`; 1 when unset. */
    replicas: number;
};

export type GraphResourceInput = {
    id: string;
    slug: string;
    environmentId: string;
    /** The Kubernetes namespace picked for its environment; unset for the generated one. */
    namespace?: string | null;
    /** "manifests" for Kubernetes resources; anything else is Compose. */
    type?: string | null;
    spec: string | null;
    draftSpec: string | null;
    /** Edited Git config files by `configs.*.file`, not committed yet (maybe deployed). */
    draftConfigFiles?: Record<string, string> | null;
    /** Services whose image the next deploy pulls again. */
    draftPulls?: { service: string; from: string }[] | null;
    /** Branch config files, read only when a deployed override was removed from the draft. */
    branchConfigFiles?: Record<string, string> | null;
    /** Staged for deletion: the next apply removes the whole resource. */
    pendingDelete?: boolean;
    /** A workload Clowder didn't deploy, shown from the snapshot in `spec`, in its own namespace. */
    imported?: boolean;
    settings: unknown;
    /**
     * The drawn spec without its values, for someone who can't see them: an anchor may use one in an
     * image or a hostname too.
     */
    visibleSpec?: string | null;
    /**
     * The `.env` and name prefix of the latest successful deploy; null if it never deployed. An
     * `env` that can't be decrypted is null, which differs from any draft.
     */
    deployed: { env: string | null; prefix: string } | null;
    /**
     * The Compose, `.env` and prefix of the latest deploy that was not cancelled, even if it is
     * still running or failed: those changes were already shipped. Null if there is none.
     * `failed` means it stopped before finishing, so the services it should have removed may
     * still be running.
     */
    attempted: {
        spec: string;
        env: string | null;
        prefix: string;
        /** The Git config files it shipped, edited ones included. */
        configFiles?: Record<string, string>;
        /** Config files it shipped as overrides instead of branch versions. */
        configOverrides?: string[];
        failed: boolean;
    } | null;
};

type GraphTemplate = Pick<Template, "appId" | "logo"> & {
    versions: Record<string, { compose: string }>;
};

/** Last path segment without registry, tag or digest: `ghcr.io/org/app:1.0` is `app`. */
function imageRepository(image: string | undefined) {
    return image
        ?.split("@")[0]
        ?.replace(/:[^/]*$/u, "")
        .split("/")
        .at(-1)
        ?.toLowerCase();
}

function mountSources(
    mounts: { type: string; source: string }[][] | undefined,
    type: "volume" | "bind",
) {
    return [
        ...new Set(
            (mounts ?? []).flat().flatMap((mount) => (mount.type === type ? [mount.source] : [])),
        ),
    ];
}

/** Compose services with their in-stack dependencies, named volumes and bind mounts. */
export function composeServices(compose: string) {
    const { services } = v.parse(composeSchema, YAML.parse(compose));
    const names = new Set(Object.keys(services));

    return Object.entries(services).map(([name, service]) => ({
        name,
        image: service?.image,
        // Dependencies on undeclared services are a Compose error, not an edge.
        dependsOn: (service?.depends_on ?? []).filter((dependency) => names.has(dependency)),
        // One entry per volume or host path, even when a service mounts it at several paths.
        volumes: mountSources(service?.volumes, "volume"),
        binds: mountSources(service?.volumes, "bind"),
        replicas: service?.deploy?.replicas ?? 1,
    }));
}

/**
 * The PersistentVolumeClaims of Kubernetes manifests, a StatefulSet's claim template drawn once,
 * plus claims they only mount, such as another resource's. Mounts by CronJobs are left out, since
 * CronJobs aren't drawn as services, except with `cronJobs` (`manifestServices`).
 */
export function manifestGraphVolumes(
    spec: string,
    { cronJobs = false }: { cronJobs?: boolean } = {},
): GraphVolume[] {
    return manifestVolumes(spec).map((volume) => {
        const mounts = volume.mounts.flatMap((mount) =>
            WORKLOAD_KINDS.has(mount.kind) || (cronJobs && mount.kind === "CronJob")
                ? [{ service: mount.workload, target: mount.path }]
                : [],
        );

        return {
            name: volume.name,
            services: [...new Set(mounts.map((mount) => mount.service))],
            mounts,
        };
    });
}

/** Declared volumes of a Compose file, plus any a service mounts without declaring. */
export function composeVolumes(compose: string): GraphVolume[] {
    const { volumes } = v.parse(composeSchema, YAML.parse(compose));

    const mounted = new Map<string, GraphVolume["mounts"]>(
        Object.keys(volumes ?? {}).map((name) => [name, []]),
    );

    for (const { volume, service, target } of volumeMounts(compose))
        mounted.set(volume, [...(mounted.get(volume) ?? []), { service, target }]);

    return [...mounted].map(([name, mounts]) => ({
        name,
        services: mounts.map((mount) => mount.service),
        mounts,
    }));
}

// The bundled templates never change, and parsing them all takes longer than most graphs.
const templateImageCache = new WeakMap<GraphTemplate[], Map<string, string>>();

/**
 * Image repository to template app id, for images a template runs under its own name
 * (`seafileltd/seafile-pro-mc` is Seafile, `postgres` is PostgreSQL). Helper images such as
 * Seafile's bundled MariaDB never borrow the Seafile logo.
 */
function templateImages(templates: GraphTemplate[]) {
    const known = templateImageCache.get(templates);

    if (known) return known;

    const images = new Map<string, string>();

    for (const template of templates) {
        if (!template.logo) continue;

        for (const { compose } of Object.values(template.versions)) {
            let services: ReturnType<typeof composeServices> = [];

            try {
                services = composeServices(compose);
            } catch {
                continue;
            }

            for (const service of services) {
                const repository = imageRepository(service.image);

                if (
                    repository &&
                    !images.has(repository) &&
                    (repository.startsWith(template.appId) || template.appId.startsWith(repository))
                )
                    images.set(repository, template.appId);
            }
        }
    }

    templateImageCache.set(templates, images);

    return images;
}

/** The template app an image runs, matched like the canvas does, for logos shown elsewhere. */
export function templateMatcher(templates: GraphTemplate[]) {
    const images = templateImages(templates);

    return (image: string | null) => images.get(imageRepository(image ?? undefined) ?? "") ?? null;
}

/** Service names of the deployed spec, or undefined when nothing was deployed or it can't be read. */
// Configs it can't read are left off the canvas rather than failing the whole resource.
function safeConfigs(compose: string) {
    try {
        return composeConfigs(compose);
    } catch {
        return [];
    }
}

function deployedServiceNames(spec: string | null, type?: string | null, imported = false) {
    if (!spec?.trim()) return undefined;

    try {
        const services =
            type === "manifests"
                ? manifestServices(spec, "", { cronJobs: imported })
                : composeServices(spec);

        return new Set(services.map((service) => service.name));
    } catch {
        return undefined;
    }
}

/** The Compose resolved through the `.env` like a deploy, so `${DB_VOLUME:-db}:/data` mounts `db`. */
function resolveCompose(compose: string, row: GraphResourceInput) {
    try {
        return interpolateCompose(
            compose,
            resourceEnv(row),
            resourceComposePrefix(row),
            "clowder-domain.invalid",
        );
    } catch {
        // An unresolvable `.env` keeps the raw entries; `${VAR}` mounts just stay hidden.
        return compose;
    }
}

/** Hostnames each service publishes via `x-ports` or `x-caddy`; `.env` fills in `${VAR}` hostnames. */
function serviceDomains(compose: string, row: GraphResourceInput, clusterDomain?: string) {
    const domains = new Map<string, string[]>();
    // Without the `.env`, variable hostnames simply stay unresolved.
    const env = resourceEnvOrEmpty(row);

    let resolved: string | undefined;

    // Resolve like a deploy so Variables built from `${CLOWDER_DOMAIN}` and friends expand.
    if (clusterDomain)
        try {
            resolved = interpolateCompose(compose, env, resourceComposePrefix(row), clusterDomain);
        } catch {
            // Falls back to the raw `.env` below.
        }

    const { entries, caddyRoutes } = resolved
        ? parseIngressCompose(resolved)
        : parseIngressCompose(compose, env);

    const add = (service: string, host: string) => {
        const hosts = domains.get(service) ?? [];

        if (!hosts.includes(host)) domains.set(service, [...hosts, host]);
    };

    for (const entry of entries) {
        if (entry.kind !== "http") continue;

        // Uncloud publishes a hostless entry at `<prefixed service>.<cluster domain>`.
        const prefix = resourceComposePrefix(row);

        const host =
            entry.hostname ??
            (clusterDomain && `${prefix ? `${prefix}-` : ""}${entry.service}.${clusterDomain}`);

        if (host) add(entry.service, host);
    }

    // Site addresses of `x-caddy` blocks, already resolved through the `.env`.
    for (const route of caddyRoutes) add(route.serviceName, route.host);

    return domains;
}

/** The spec the canvas draws, like Railway: the draft wins. */
export function savedSpec({ spec, draftSpec }: Pick<GraphResourceInput, "spec" | "draftSpec">) {
    return draftSpec?.trim() ? draftSpec : spec?.trim() ? spec : null;
}

/** Calls `found` with each text `visible` lacks at the same place, and the name of its field. */
function hiddenTexts<Node>(
    whole: Node,
    visible: Node,
    found: (field: string, text: string) => void,
    field = "",
) {
    if (Array.isArray(whole))
        for (const [index, item] of whole.entries())
            hiddenTexts(item, Array.isArray(visible) ? visible[index] : undefined, found, field);
    else if (isObject(whole))
        for (const [key, value] of Object.entries(whole))
            hiddenTexts(value, isObject(visible) ? visible[key] : undefined, found, key);
    else if (whole !== visible) found(field, String(whole));
}

/**
 * Hides what's drawn of the manifests in `spec` where `visible`, the same ones without their values,
 * hides the field it came from.
 */
function manifestMask(spec: string, visible: string | null) {
    const hidden = new Map<string, Set<string>>();
    const shown = YAML.parseAllDocuments(visible ?? "");

    for (const [index, document] of YAML.parseAllDocuments(spec).entries())
        hiddenTexts(document.toJS(), shown[index]?.toJS(), (field, text) =>
            hidden.set(field, (hidden.get(field) ?? new Set()).add(text)),
        );

    const names = [...(hidden.get("claimName") ?? []), ...(hidden.get("name") ?? [])];

    return {
        text: (text: string, ...fields: string[]) =>
            fields.some((field) => hidden.get(field)?.has(text)) ? HIDDEN_VALUE : text,
        // Still told apart, since cards are known by it. A StatefulSet's claims join two names.
        volume: (volume: string) =>
            names.some(
                (name) =>
                    volume === name || volume.startsWith(`${name}-`) || volume.endsWith(`-${name}`),
            )
                ? hideHost(volume)
                : volume,
    };
}

const noMask: ReturnType<typeof manifestMask> = { text: (text) => text, volume: (name) => name };

/**
 * Each resource's Variables whose value the next deploy changes: ones edited since its last deploy,
 * and ones built on such a variable, here or in another resource. A resource reading one has to
 * deploy along with it.
 * shortcut: edited container env in manifests isn't followed to its readers, when Kubernetes
 * templates get companions.
 */
function changingVariables(
    rows: (Pick<GraphResourceInput, "id" | "slug" | "type" | "spec" | "draftSpec" | "settings"> & {
        attempted: { env: string | null } | null;
    })[],
) {
    const saved = new Map(
        rows.map((row) => {
            try {
                return [row.id, parseEnv(referenceEnv(row, savedSpec(row)))] as const;
            } catch {
                // Unreadable Variables say nothing about what changed.
                return [row.id, null] as const;
            }
        }),
    );

    const changing = new Map(
        rows.map((row) => {
            const next = saved.get(row.id);
            const live = row.attempted?.env;

            if (!next || row.type === "manifests" || live === null || live === undefined)
                return [row.id, new Set<string>()] as const;

            const before = parseEnv(live);

            return [
                row.id,
                new Set(
                    Object.keys({ ...before, ...next }).filter((key) => before[key] !== next[key]),
                ),
            ] as const;
        }),
    );

    // Until a pass finds no more: a variable can be built on one that is itself built on another.
    for (let found = true; found;) {
        found = false;

        for (const [id, variables] of saved)
            for (const [key, value = ""] of Object.entries(variables ?? {})) {
                const own = changing.get(id)!;

                const follows =
                    !own.has(key) &&
                    (Array.from(value.matchAll(/\$\{?([A-Za-z_]\w*)/gu)).some(([, name = ""]) =>
                        own.has(name),
                    ) ||
                        Array.from(value.matchAll(VARIABLE_REFERENCE)).some(
                            ([, other = "", name = ""]) =>
                                changing.get(referenceResourceId(other) ?? "")?.has(name),
                        ));

                if (follows) {
                    own.add(key);
                    found = true;
                }
            }
    }

    return changing;
}

/**
 * Services and same-project references for each resource on the project canvas.
 * The deployed spec wins over the draft, and a broken spec never fails the whole graph.
 * Logos are sent once per template rather than once per service.
 */
export function buildProjectGraph(
    rows: GraphResourceInput[],
    templates: GraphTemplate[],
    clusterDomain?: string,
) {
    const ids = new Set(rows.map((row) => row.id));
    const images = templateImages(templates);
    const logos: Record<string, string> = {};
    const changing = changingVariables(rows);

    const resources = rows.map((row) => {
        // The canvas shows staged edits, and what changed is flagged.
        const saved = savedSpec(row);

        // Compose is drawn without its values. Manifests name workloads by values an anchor may share,
        // so they're drawn whole and lose the rest after.
        const compose =
            row.type === "manifests" || row.visibleSpec === undefined ? saved : row.visibleSpec;

        let mask = noMask;
        const deployed = deployedServiceNames(row.spec, row.type, row.imported);
        const live = row.imported ? importedWorkload(compose) : null;
        let services: GraphService[] = [];
        let volumes: GraphVolume[] = [];
        let configs: GraphConfig[] = [];
        let parseError = false;

        if (compose && row.type === "manifests") {
            try {
                if (row.visibleSpec !== undefined) mask = manifestMask(compose, row.visibleSpec);

                // An imported CronJob is its card's one workload, so it is drawn as a service.
                volumes = manifestGraphVolumes(compose, { cronJobs: row.imported }).map(
                    (volume) => ({
                        ...volume,
                        name: mask.volume(volume.name),
                        mounts: volume.mounts.map((mount) => ({
                            ...mount,
                            target: mask.text(mount.target, "mountPath"),
                        })),
                    }),
                );
                services = manifestServices(
                    compose,
                    row.imported
                        ? (live?.namespace ?? "")
                        : environmentNamespace(row.environmentId, row.namespace),
                    { cronJobs: row.imported },
                ).map((service) => ({
                    ...service,
                    image: service.image && mask.text(service.image, "image"),
                    domains: service.domains.map((host) => mask.text(host, "host", "hostnames")),
                    isNew: deployed !== undefined && !deployed.has(service.name),
                    template: images.get(
                        imageRepository(service.image && mask.text(service.image, "image")) ?? "",
                    ),
                    // Only a deployed workload's Service answers at that name; an imported one runs.
                    internalHostname:
                        (row.deployed || row.imported) && deployed?.has(service.name)
                            ? service.internalHostname
                            : null,
                    dependsOn: [],
                    volumes: volumes.flatMap((volume) =>
                        volume.services.includes(service.name) ? [volume.name] : [],
                    ),
                    binds: [],
                    configs: [],
                }));
            } catch {
                parseError = true;
            }
        } else if (compose) {
            try {
                const domains = serviceDomains(compose, row, clusterDomain);
                const resolved = resolveCompose(compose, row);

                // By name, which an anchor may share with a value.
                const edges = new Map(
                    saved && saved !== compose
                        ? composeServices(saved).map(({ name, dependsOn }) => [name, dependsOn])
                        : [],
                );

                configs = safeConfigs(compose);
                services = composeServices(resolved).map((service) => ({
                    ...service,
                    dependsOn: edges.get(service.name) ?? service.dependsOn,
                    configs: configs.flatMap((config) =>
                        config.services.includes(service.name) ? [config.name] : [],
                    ),
                    isNew: deployed !== undefined && !deployed.has(service.name),
                    template: images.get(imageRepository(service.image) ?? ""),
                    domains: domains.get(service.name) ?? [],
                    // Named with the deployed prefix, since that is what runs on the cluster.
                    internalHostname:
                        row.deployed && deployed?.has(service.name)
                            ? internalHostname(service.name, row.deployed.prefix || undefined)
                            : null,
                }));
                volumes = composeVolumes(resolved);
            } catch {
                parseError = true;
            }
        }

        for (const { template } of services) {
            const logo = templates.find((entry) => entry.appId === template)?.logo;

            if (template && logo) logos[template] = logo;
        }

        let references: string[] = [];

        try {
            references = referencedResourceIds(referenceEnv(row, compose)).filter(
                (id) => id !== row.id && ids.has(id),
            );
        } catch {
            // Unparseable `.env` contributes no edges; the Variables page reports it.
        }

        const draftOnly = !row.spec?.trim() && compose !== null;

        // A different prefix renames every service, so the next deploy replaces all of them.
        const prefixChanged =
            row.deployed !== null && row.deployed.prefix !== (resourceComposePrefix(row) ?? "");

        const kept = new Set(services.map((service) => service.name));

        // A deploy never removes a service another resource runs (a moved one), like `staleServices`.
        const ownedElsewhere = new Set(
            rows.flatMap((other) =>
                other.id !== row.id && other.deployed?.prefix === row.deployed?.prefix
                    ? [...(deployedServiceNames(other.spec, other.type) ?? [])]
                    : [],
            ),
        );

        const removed = [...(deployed ?? [])].filter(
            (name) =>
                row.pendingDelete ||
                (!ownedElsewhere.has(name) && (prefixChanged || !kept.has(name))),
        );

        // Like Railway, deploying ships staged changes: a queued, running or failed deploy
        // reports on its card, and only edits made after it count as staged again.
        // A failed deploy may not have removed its services yet, which would leave the old ones
        // running (a moved service next to its new copy), so those stay staged until one succeeds.
        const configOverrides = row.draftConfigFiles ?? {};
        const branchConfigs = row.branchConfigFiles;

        // Config edits stay staged until shipped, committed or not; removing a shipped override stages the branch file again.
        const removedOverride = (row.attempted?.configOverrides ?? [])
            .filter((file) => !(file in configOverrides))
            .some((file) => {
                if (!branchConfigs) return true;

                return (row.attempted?.configFiles?.[file] ?? "") !== (branchConfigs[file] ?? "");
            });

        const configChanged =
            Object.entries(configOverrides).some(
                ([file, text]) => row.attempted?.configFiles?.[file] !== text,
            ) || removedOverride;

        // Null like a deployed copy that can't be decrypted: two unreadable ones aren't a change.
        const draftEnv = hasUnreadableEnv(row) ? null : resourceEnv(row);

        const changed =
            row.pendingDelete ||
            stagedPulls(row.draftSpec, row.draftPulls).length > 0 ||
            configChanged ||
            (row.attempted
                ? row.draftSpec !== row.attempted.spec ||
                  draftEnv !== row.attempted.env ||
                  Boolean(changing.get(row.id)?.size) ||
                  (resourceComposePrefix(row) ?? "") !== row.attempted.prefix ||
                  (row.attempted.failed && removed.length > 0)
                : draftOnly ||
                  Boolean(
                      row.spec?.trim() && row.draftSpec?.trim() && row.draftSpec !== row.spec,
                  ) ||
                  (row.deployed !== null && row.deployed.env !== draftEnv) ||
                  prefixChanged);

        return {
            id: row.id,
            imported: row.imported ?? false,
            // What an imported resource runs, as its snapshot records it; null on any other.
            importedWorkload: live && {
                ...live,
                schedule: live.schedule && mask.text(live.schedule, "schedule"),
            },
            draftOnly,
            pendingDelete: row.pendingDelete ?? false,
            // Anything the next deploy would change: a first deploy, Compose edits, variables,
            // ones it reads from another resource, or the prefix setting.
            changed,
            // Running services the next deploy stops and removes (their volumes stay).
            removed,
            parseError,
            services,
            volumes,
            configs,
            references,
        };
    });

    return { resources, logos };
}

/**
 * The canvas entry of a resource without a Compose: a sandbox's VM with its volume as a tray, or a
 * volume nothing mounts, as a card of its own.
 */
export function volumeGraph(volume: string, sandbox: { slug: string; image: string } | null) {
    if (!sandbox) return { services: [], volumes: [{ name: volume, services: [], mounts: [] }] };

    const service = sandboxServiceName(sandbox.slug);

    return {
        services: [
            {
                name: service,
                image: sandbox.image,
                isNew: false,
                template: undefined,
                domains: [],
                internalHostname: internalHostname(service),
                dependsOn: [],
                volumes: [volume],
                binds: [],
                configs: [],
                replicas: 1,
            },
        ] satisfies GraphService[],
        volumes: [
            { name: volume, services: [service], mounts: [{ service, target: SANDBOX_DATA }] },
        ] satisfies GraphVolume[],
    };
}
