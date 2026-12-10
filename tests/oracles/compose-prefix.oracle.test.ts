/**
 * This oracle owns the promise that a deploy's Compose prefix renames every service, named volume,
 * config and secret, and every reference to one, exactly once, and that `unformatComposeFile`
 * takes exactly that prefix back off. It owns `formatComposeFile` and `unformatComposeFile` in
 * `packages/uncloud/src/compose.ts`, checked on the files they return, read with merge keys resolved.
 *
 * ```ts
 * formatComposeFile(compose, "p").yaml // → services p-web, p-db; `depends_on: [db]` → [p-db]; `data:/d` → p-data:/d
 * formatComposeFile(compose, "p").yaml // → `./src:/s`, `$VOL:/d` and `volumes_from: [container:vpn]` as written
 * formatComposeFile(compose, "p").serviceNames // → ["p-web", "p-db"]
 * unformatComposeFile(formatComposeFile(compose, "p").yaml, "p") // → the same Compose data as compose
 * unformatComposeFile(withBoth_a_and_p_a, "p") // → throws: the names collide
 * ```
 *
 * Why does a worker that merges its web service (`worker: { <<: *web }`) end up depending on
 * `p-p-db`? The anchored service is one YAML node reached twice: once as a service and once as a
 * merge source. Renaming it on both visits prefixes its references twice, and the round trip
 * hides it, because unformatting strips twice too.
 *
 * Three parts decide the answer. The names: each service key and each top-level volume, config
 * and secret key. The references: `depends_on`, `links`, `extends` (with or without `file`),
 * `volumes_from` services, `network_mode: service:`, named volume mounts (short or long, `volume`
 * type), service `configs` and `secrets` (short or long), and `x-caddy` upstreams naming a
 * service of this file. Everything else that looks like a name is not one of this file's: bind
 * and path mounts, `$VAR` sources, and `container:` targets. The merge:
 * `<<` copies other maps' keys into a service, its own keys winning, from an `x-` extension, from
 * another service, or from a list of both, earlier sources winning.
 *
 * The laws. Prefix once: for every Compose file and prefix `p`, the formatted file names each
 * name `p-<name>` and each reference `p-<name>`, leaves everything else as written, and
 * `serviceNames` lists the renamed services in file order; without a prefix nothing changes. The
 * prefix makes each resource's services and volumes distinct to Uncloud (compose.ts:20-24); a
 * reference renamed twice, or one renamed that names something else, points at nothing (Compose
 * spec: `volumes_from` takes `container:<name>`). Unprefix:
 * for every file and prefix `p`, `unformatComposeFile` removes one leading `p-` from each name
 * and reference, and throws when that makes two keys of one map equal ("Undo only the
 * transformations made by formatComposeFile", compose.ts:1185; the collision, :1194). Round trip:
 * for every file, unformatting the formatted file reads as the same data. Rejects: a text that
 * is not YAML, has no `services` map, names a service with a non-string, or lists a config or
 * secret that is neither a name nor a map, throws (compose.ts:482-498, :166, :303).
 *
 * The model renames the plan's names directly, without YAML, and resolves merges the way YAML
 * merge keys do. Histories are files of one to three services from `web`, `db`, `a` and `p-a`
 * (a name that already starts with the prefix), each with any reference kind in any of its
 * forms, sharing them through merges or not, with prefix `p` or none. The driver observes the
 * returned file parsed with merge keys resolved, `serviceNames` and `serviceCount`, or the throw.
 *
 * Limits. Anchors on parts of a service (`volumes: &v`) are not generated. An upstream that
 * literally names `p-<x>` beside a service `<x>` is not generated: after formatting it reads as
 * this file's service, so the round trip strips it. The contents of `x-`
 * extensions are compared only by the round trip. Text layout is not compared.
 */
import fc from "fast-check";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import YAML from "yaml";

import { formatComposeFile, unformatComposeFile } from "../../packages/uncloud/src/compose";

const SERVICES = ["web", "db", "a", "p-a"];

const VOLUMES = ["data", "cache", "p-cache"];

// Sources that are not named volumes: paths, a home dir, a Windows drive, a variable.
const PATHS = ["/abs", "./rel", "../up", "~/home", "C:\\win", "$VOL"];

const FILE_REFS = ["conf", "p-conf"];

// --- Histories -------------------------------------------------------------------------------

type Mount =
    | { kind: "short"; source: string }
    | { kind: "anonymous" }
    | { kind: "long"; type: string; source: string };

type FileRef = { long: boolean; name: string };

type Form = "list" | "scalar" | "map";

type Fragment = {
    volumes: Mount[];
    volumesScalar: boolean;
    dependsOn: string[];
    dependsOnMap: boolean;
    links: { name: string; alias: boolean }[];
    configs: FileRef[];
    configsForm: Form;
    secrets: FileRef[];
    secretsForm: Form;
    upstream: string[];
    extendsRef: { service: string; file: boolean }[];
    volumesFrom: { container: boolean; name: string; ro: boolean }[];
    networkMode: string[];
};

type ServicePlan = { name: string; own: Fragment; merge: "none" | "base" | "first" | "both" };

type ComposePlan = { services: ServicePlan[]; base: Fragment; prefix: string };

const fileRefArb = fc.record({ long: fc.boolean(), name: fc.constantFrom(...FILE_REFS) });

const fragmentArb: fc.Arbitrary<Fragment> = fc.record({
    volumes: fc.array(
        fc.oneof(
            fc.record({
                kind: fc.constant("short"),
                source: fc.constantFrom(...VOLUMES, ...PATHS),
            }),
            fc.record({ kind: fc.constant("anonymous") }),
            fc.record({
                kind: fc.constant("long"),
                type: fc.constantFrom("volume", "", "bind", "tmpfs", "npipe", "cluster", "image"),
                source: fc.constantFrom(...VOLUMES, ...PATHS),
            }),
        ),
        { maxLength: 2 },
    ),
    volumesScalar: fc.boolean(),
    dependsOn: fc.uniqueArray(fc.constantFrom(...SERVICES), { maxLength: 2 }),
    dependsOnMap: fc.boolean(),
    links: fc.array(fc.record({ name: fc.constantFrom(...SERVICES), alias: fc.boolean() }), {
        maxLength: 1,
    }),
    configs: fc.uniqueArray(fileRefArb, { maxLength: 2, selector: (ref) => ref.name }),
    configsForm: fc.constantFrom("list", "scalar", "map"),
    secrets: fc.uniqueArray(fileRefArb, { maxLength: 2, selector: (ref) => ref.name }),
    secretsForm: fc.constantFrom("list", "scalar", "map"),
    // `other` names a service of another resource. A literal upstream that carries this resource's
    // own prefix (`p-a` beside `a`) is a limit: after formatting it looks like this file's service.
    upstream: fc.array(fc.constantFrom("web", "db", "a", "other"), { maxLength: 1 }),
    extendsRef: fc.array(fc.record({ service: fc.constantFrom(...SERVICES), file: fc.boolean() }), {
        maxLength: 1,
    }),
    volumesFrom: fc.array(
        fc.record({
            container: fc.boolean(),
            name: fc.constantFrom(...SERVICES),
            ro: fc.boolean(),
        }),
        { maxLength: 2 },
    ),
    networkMode: fc.array(
        fc.constantFrom("host", ...SERVICES.map((name) => `service:${name}`), "container:vpn"),
        { maxLength: 1 },
    ),
});

const composeArb: fc.Arbitrary<ComposePlan> = fc.record({
    services: fc.uniqueArray(
        fc.record({
            name: fc.constantFrom(...SERVICES),
            own: fragmentArb,
            merge: fc.constantFrom("none", "base", "first", "both"),
        }),
        { minLength: 1, maxLength: 3, selector: (service) => service.name },
    ),
    base: fragmentArb,
    prefix: fc.constantFrom("p", ""),
});

// --- Rendering ---------------------------------------------------------------------------------

const mountText = (mount: Mount) =>
    mount.kind === "anonymous"
        ? "/anon"
        : mount.kind === "short"
          ? `${mount.source}:/d`
          : { ...(mount.type ? { type: mount.type } : {}), source: mount.source, target: "/d" };

const fileRefText = (ref: FileRef) => (ref.long ? { source: ref.name, target: "/t" } : ref.name);

/** A list in the form a plan asks for; the scalar and map forms hold only the first entry. */
function formed(refs: FileRef[], form: Form) {
    const first = refs[0];

    if (!first || form === "list") return refs.map(fileRefText);

    return form === "scalar" ? first.name : { source: first.name, target: "/t" };
}

/** The keys a fragment sets, as YAML-ready data in a fixed order. */
function fragmentData(fragment: Fragment, prefix: (key: string) => string = (key) => key) {
    const value: Record<string, unknown> = {};

    const firstMount = fragment.volumes[0];

    if (firstMount)
        value[prefix("volumes")] =
            fragment.volumesScalar && fragment.volumes.length === 1
                ? mountText(firstMount)
                : fragment.volumes.map(mountText);

    if (fragment.dependsOn.length > 0)
        value.depends_on = fragment.dependsOnMap
            ? Object.fromEntries(
                  fragment.dependsOn.map((name) => [name, { condition: "service_started" }]),
              )
            : fragment.dependsOn;

    if (fragment.links.length > 0)
        value.links = fragment.links.map((link) => (link.alias ? `${link.name}:alias` : link.name));

    if (fragment.configs.length > 0) value.configs = formed(fragment.configs, fragment.configsForm);

    if (fragment.secrets.length > 0) value.secrets = formed(fragment.secrets, fragment.secretsForm);

    if (fragment.upstream.length > 0)
        value["x-caddy"] = fragment.upstream
            .map((name) => `reverse_proxy {{ upstreams "${name}" 80 }}`)
            .join("\n");

    for (const ref of fragment.extendsRef)
        value.extends = ref.file
            ? { file: "./common.yml", service: ref.service }
            : { service: ref.service };

    if (fragment.volumesFrom.length > 0)
        value.volumes_from = fragment.volumesFrom.map(
            (from) => `${from.container ? "container:" : ""}${from.name}${from.ro ? ":ro" : ""}`,
        );

    for (const mode of fragment.networkMode) value.network_mode = mode;

    return value;
}

const indent = (lines: string[], by: string) => lines.map((line) => `${by}${line}`);

const yamlLines = (value: Record<string, unknown>) =>
    Object.keys(value).length === 0 ? [] : YAML.stringify(value).trimEnd().split("\n");

/** Every fragment a service's resolved map draws from, later ones winning. */
function fragmentsOf(plan: ComposePlan, service: ServicePlan): Fragment[] {
    const first = plan.services[0];

    const fromFirst = first && first !== service ? fragmentsOf(plan, first) : [];

    // `<<: [*base, *first]`: earlier sources win, so base goes after first here.
    if (service.merge === "both" && fromFirst.length > 0)
        return [...fromFirst, plan.base, service.own];

    if (service.merge === "base" || service.merge === "both") return [plan.base, service.own];

    if (service.merge === "first" && fromFirst.length > 0) return [...fromFirst, service.own];

    return [service.own];
}

const mergesFirst = (service: ServicePlan, index: number) =>
    index > 0 && (service.merge === "first" || service.merge === "both");

const usesBase = (plan: ComposePlan) =>
    plan.services.some((service) => service.merge === "base" || service.merge === "both");

const firstIsMerged = (plan: ComposePlan) =>
    plan.services.some((service, index) => mergesFirst(service, index));

function render(plan: ComposePlan) {
    const lines: string[] = [];

    // An empty anchor must still be a map: YAML merges only maps.
    if (usesBase(plan)) {
        const base = yamlLines(fragmentData(plan.base));

        lines.push(base.length > 0 ? "x-base: &base" : "x-base: &base {}", ...indent(base, "  "));
    }

    lines.push("services:");

    plan.services.forEach((service, index) => {
        const anchor = index === 0 && firstIsMerged(plan) ? " &first" : "";

        const first = mergesFirst(service, index);

        const merge =
            service.merge === "both" && first
                ? ["<<: [*base, *first]"]
                : service.merge === "base" || service.merge === "both"
                  ? ["<<: *base"]
                  : first
                    ? ["<<: *first"]
                    : [];

        lines.push(
            `  ${service.name}:${anchor}`,
            ...indent(
                [...merge, `image: img-${index}`, ...yamlLines(fragmentData(service.own))],
                "    ",
            ),
        );
    });

    const used = (pick: (fragment: Fragment) => string[]) => [
        ...new Set(plan.services.flatMap((service) => fragmentsOf(plan, service).flatMap(pick))),
    ];

    const volumes = used((fragment) =>
        fragment.volumes.flatMap((mount) =>
            mount.kind !== "anonymous" && VOLUMES.includes(mount.source) ? [mount.source] : [],
        ),
    );

    if (volumes.length > 0) lines.push("volumes:", ...volumes.map((name) => `  ${name}: {}`));

    const configs = used((fragment) => fragment.configs.map((ref) => ref.name));

    if (configs.length > 0)
        lines.push("configs:", ...configs.map((name) => `  ${name}: { content: x }`));

    const secrets = used((fragment) => fragment.secrets.map((ref) => ref.name));

    if (secrets.length > 0)
        lines.push("secrets:", ...secrets.map((name) => `  ${name}: { file: /k }`));

    return `${lines.join("\n")}\n`;
}

// --- The model ----------------------------------------------------------------------------------

type Rename = (name: string) => string;

const prefixWith = (prefix: string): Rename =>
    prefix ? (name) => `${prefix}-${name}` : (name) => name;

const unprefixWith =
    (prefix: string): Rename =>
    (name) =>
        prefix && name.startsWith(`${prefix}-`) ? name.slice(prefix.length + 1) : name;

// A named volume: not a path, a home dir or a variable. A long source is never a Windows drive
// either; a short one is split at its first `:`, so `C:\win:/d` names the volume `C`, as Linux
// reads it (tests/api/compose.test.ts:748).
const isNamed = (source: string) => VOLUMES.includes(source);

const isShortNamed = (source: string) => VOLUMES.includes(source) || /^[A-Za-z]:\\/u.test(source);

const NOT_VOLUME_TYPES = new Set(["bind", "tmpfs", "npipe", "cluster", "image"]);

/** Renames the part of a short mount's source before its first `:`. */
function renameShortSource(source: string, rename: Rename) {
    const [head = "", ...rest] = source.split(":");

    return [rename(head), ...rest].join(":");
}

/** A fragment's keys as the returned file must read them, every reference renamed by `rename`. */
function renamedFragment(fragment: Fragment, rename: Rename, fileServices: Set<string>) {
    const renameMount = (mount: Mount) =>
        mount.kind === "short" && isShortNamed(mount.source)
            ? { ...mount, source: renameShortSource(mount.source, rename) }
            : mount.kind === "long" && !NOT_VOLUME_TYPES.has(mount.type) && isNamed(mount.source)
              ? { ...mount, source: rename(mount.source) }
              : mount;

    const renameRef = (ref: FileRef) => ({ ...ref, name: rename(ref.name) });

    return fragmentData({
        ...fragment,
        volumes: fragment.volumes.map(renameMount),
        dependsOn: fragment.dependsOn.map(rename),
        links: fragment.links.map((link) => ({ ...link, name: rename(link.name) })),
        configs: fragment.configs.map(renameRef),
        secrets: fragment.secrets.map(renameRef),
        // Only this file's services are renamed inside upstreams.
        upstream: fragment.upstream.map((name) => (fileServices.has(name) ? rename(name) : name)),
        // `extends.service` is renamed even beside `file` (tests/api/compose.test.ts:384).
        extendsRef: fragment.extendsRef.map((ref) => ({ ...ref, service: rename(ref.service) })),
        // `container:<name>` names a container, not a service.
        volumesFrom: fragment.volumesFrom.map((from) =>
            from.container ? from : { ...from, name: rename(from.name) },
        ),
        networkMode: fragment.networkMode.map((mode) =>
            mode.startsWith("service:") ? `service:${rename(mode.slice("service:".length))}` : mode,
        ),
    });
}

/** The file as `transform` must return it: resolved services and top-level names, or a collision. */
function expectedFile(plan: ComposePlan, rename: Rename) {
    const fileServices = new Set(plan.services.map((service) => service.name));

    const input = YAML.parse(render(plan), { merge: true });

    const services = plan.services.map((service, index) => {
        const resolved: Record<string, unknown> = {};

        // A merge copies the sources' keys and the service's own keys replace them (YAML merge keys).
        for (const fragment of fragmentsOf(plan, service))
            Object.assign(resolved, renamedFragment(fragment, rename, fileServices));

        return [rename(service.name), { image: `img-${index}`, ...resolved }] as const;
    });

    const keysOf = (section: string) => Object.keys(input?.[section] ?? {}).map(rename);

    const collides = [
        services.map(([name]) => name),
        keysOf("volumes"),
        keysOf("configs"),
        keysOf("secrets"),
    ]
        .concat(
            plan.services
                .flatMap((service) => fragmentsOf(plan, service))
                .flatMap((fragment) =>
                    fragment.dependsOnMap && fragment.dependsOn.length > 0
                        ? [fragment.dependsOn.map(rename)]
                        : [],
                ),
        )
        .some((keys) => new Set(keys).size < keys.length);

    return {
        collides,
        file: {
            services,
            volumes: keysOf("volumes"),
            configs: keysOf("configs"),
            secrets: keysOf("secrets"),
            serviceNames: services.map(([name]) => name),
            serviceCount: services.length,
        },
    };
}

/** The deployed view: services with their resolved keys, the top-level names, and the summary. */
function observedFile(yaml: string, serviceNames: string[], serviceCount: number) {
    const data = YAML.parse(yaml, { merge: true });

    return {
        services: Object.entries(data?.services ?? {}),
        volumes: Object.keys(data?.volumes ?? {}),
        configs: Object.keys(data?.configs ?? {}),
        secrets: Object.keys(data?.secrets ?? {}),
        serviceNames,
        serviceCount,
    };
}

// --- Laws -------------------------------------------------------------------------------------

const reached = (plan: ComposePlan) => {
    const fragments = plan.services.flatMap((service) => fragmentsOf(plan, service));

    return [
        ...(usesBase(plan) ? ["x-base merge"] : []),
        ...(firstIsMerged(plan) ? ["service merge"] : []),
        ...(plan.services.some(
            (service, index) => service.merge === "both" && mergesFirst(service, index),
        )
            ? ["two-source merge"]
            : []),
        ...(plan.services.some((service) => service.name.startsWith("p-"))
            ? ["prefix-shaped name"]
            : []),
        ...(fragments.some((fragment) => fragment.volumesFrom.some((from) => from.container))
            ? ["container reference"]
            : []),
        ...(fragments.some((fragment) => fragment.extendsRef.some((ref) => ref.file))
            ? ["other file"]
            : []),
        ...(plan.prefix === "" ? ["no prefix"] : []),
    ];
};

const STATES = [
    "service merge",
    "x-base merge",
    "two-source merge",
    "prefix-shaped name",
    "container reference",
    "other file",
    "no prefix",
];

const emptyFragment: Fragment = {
    volumes: [],
    volumesScalar: false,
    dependsOn: [],
    dependsOnMap: false,
    links: [],
    configs: [],
    configsForm: "list",
    secrets: [],
    secretsForm: "list",
    upstream: [],
    extendsRef: [],
    volumesFrom: [],
    networkMode: [],
};

const constructed = [
    {
        name: "a service merged into another",
        enters: ["service merge", "prefix-shaped name"],
        build: (plan: ComposePlan): ComposePlan => ({
            prefix: "p",
            base: plan.base,
            services: [
                {
                    name: "web",
                    merge: "none",
                    own: {
                        ...emptyFragment,
                        volumes: [{ kind: "short", source: "data" }],
                        dependsOn: ["db"],
                        configs: [{ long: false, name: "conf" }],
                        secrets: [{ long: true, name: "conf" }],
                        upstream: ["web"],
                    },
                },
                { name: "p-a", merge: "first", own: emptyFragment },
                { name: "db", merge: "none", own: emptyFragment },
            ],
        }),
    },
    {
        name: "an x-base merged into services",
        enters: ["x-base merge", "prefix-shaped name"],
        build: (plan: ComposePlan): ComposePlan => ({
            prefix: "p",
            base: {
                ...plan.base,
                volumes: [{ kind: "long", type: "volume", source: "p-cache" }],
                dependsOn: ["p-a"],
            },
            services: [
                { name: "p-a", merge: "base", own: emptyFragment },
                { name: "web", merge: "base", own: emptyFragment },
            ],
        }),
    },
    {
        name: "two merge sources",
        enters: ["two-source merge", "x-base merge", "service merge"],
        build: (plan: ComposePlan): ComposePlan => ({
            prefix: "p",
            base: { ...emptyFragment, dependsOn: ["db"] },
            services: [
                {
                    name: "web",
                    merge: "none",
                    own: {
                        ...emptyFragment,
                        dependsOn: ["a"],
                        links: [{ name: "db", alias: true }],
                    },
                },
                { name: "a", merge: "both", own: emptyFragment },
                { name: "db", merge: "none", own: plan.services[0]?.own ?? emptyFragment },
            ],
        }),
    },
    {
        name: "references to other things",
        enters: ["container reference", "other file"],
        build: (plan: ComposePlan): ComposePlan => ({
            prefix: "p",
            base: plan.base,
            services: [
                {
                    name: "web",
                    merge: "none",
                    own: {
                        ...emptyFragment,
                        volumesFrom: [
                            { container: true, name: "db", ro: false },
                            { container: false, name: "db", ro: true },
                        ],
                        extendsRef: [{ service: "db", file: true }],
                        networkMode: ["container:vpn"],
                    },
                },
                {
                    name: "db",
                    merge: "none",
                    own: {
                        ...emptyFragment,
                        extendsRef: [{ service: "web", file: false }],
                        networkMode: ["service:web"],
                    },
                },
            ],
        }),
    },
    {
        name: "no prefix",
        enters: ["no prefix"],
        build: (plan: ComposePlan): ComposePlan => ({ ...plan, prefix: "" }),
    },
];

const histories = {
    arbitrary: composeArb,
    runs: 150,
    fixedSeeds: [1],
    states: STATES,
    constructed,
};

/** Calls `transform`, recording its file and summary, or its throw. */
function observeTransform(
    observe: (checkpoint: string, value: unknown) => void,
    transform: () => { yaml: string; serviceNames: string[]; serviceCount: number },
) {
    try {
        const result = transform();

        observe("file", observedFile(result.yaml, result.serviceNames, result.serviceCount));
    } catch (error) {
        observe("file", { threw: String(error) });
    }
}

oracleProperty({
    id: "compose-prefix/prefix-once",
    law: {
        statement:
            "For every Compose file and prefix p, the formatted file, read with merge keys resolved, names each service, named volume, config and secret p-<name> and each reference to one p-<name>, leaves bind and path mounts, $VAR sources, container: targets and other upstreams as written, and serviceNames and serviceCount list the renamed services in order; without a prefix nothing changes.",
        authority:
            'packages/uncloud/src/compose.ts:20-24: the prefix is "Unique, so Uncloud treats each resource\'s services and volumes as distinct"; :330 "Only this file\'s services" for upstreams; Compose spec: volumes_from takes `container:<name>`; tests/api/compose.test.ts:384 (extends beside file) and :748 (a short Windows drive names a volume).',
        limits: "No anchors on parts of a service. x- extension contents are not compared here.",
    },
    owns: ["packages/uncloud/src/compose.ts#formatComposeFile"],
    histories,
    model: (plan: ComposePlan) => expectedFile(plan, prefixWith(plan.prefix)).file,
    // Each name is renamed in one visit and a bad file is refused at once: more work shows a lost shortcut.
    work: { ratio: 1 },
    reached,
    driver: (plan: ComposePlan, observe) =>
        observeTransform(observe, () => formatComposeFile(render(plan), plan.prefix || undefined)),
    check: (_plan, observations, expected) =>
        differs("file", "prefix once", observations[0]?.value, expected) ?? pass,
    calibrations: [
        {
            name: "a reference renamed twice",
            law: "prefix once",
            history: { constructed: "an x-base merged into services" },
            corrupt: (trace) =>
                trace.map((observation) => ({
                    ...observation,
                    value: JSON.parse(
                        JSON.stringify(observation.value).replaceAll('"p-p-a"', '"p-p-p-a"'),
                    ),
                })),
        },
    ],
});

oracleProperty({
    id: "compose-prefix/unprefix",
    law: {
        statement:
            "For every Compose file and prefix p, unformatComposeFile removes one leading p- from each service, named volume, config and secret name and each reference to one, leaves everything else as written, and throws when that makes two keys of one map equal.",
        authority:
            'packages/uncloud/src/compose.ts:1185: "Undo only the transformations made by formatComposeFile; keep user YAML intact."; :1193: "A redeploy may introduce two names that collapse to the same unprefixed key" (it throws).',
        limits: "No anchors on parts of a service. x- extension contents are not compared here.",
    },
    owns: ["packages/uncloud/src/compose.ts#unformatComposeFile"],
    histories,
    model: (plan: ComposePlan) => {
        const expected = expectedFile(plan, unprefixWith(plan.prefix));

        return expected.collides ? { collides: true } : expected.file;
    },
    reached,
    driver: (plan: ComposePlan, observe) =>
        observeTransform(observe, () => {
            const yaml = unformatComposeFile(render(plan), plan.prefix || undefined);
            const services = Object.keys(YAML.parse(yaml)?.services ?? {});

            return { yaml, serviceNames: services, serviceCount: services.length };
        }),
    check: (_plan, observations, expected) => {
        const observed = observations[0]?.value;

        if ("collides" in expected)
            return (
                differs(
                    "file",
                    "unprefix",
                    JSON.stringify(observed).includes("collide"),
                    true,
                    "colliding names did not throw",
                ) ?? pass
            );

        return differs("file", "unprefix", observed, expected) ?? pass;
    },
    calibrations: [
        {
            name: "a prefix left on",
            law: "unprefix",
            history: { constructed: "an x-base merged into services" },
            corrupt: (trace) =>
                trace.map((observation) => ({
                    ...observation,
                    value: JSON.parse(
                        JSON.stringify(observation.value).replaceAll('"web"', '"p-web"'),
                    ),
                })),
        },
    ],
});

oracleProperty({
    id: "compose-prefix/round-trip",
    law: {
        statement:
            "For every Compose file c and prefix p, unformatComposeFile(formatComposeFile(c, p).yaml, p) reads, with merge keys resolved, as the same data as c.",
        authority:
            'packages/uncloud/src/compose.ts:1185: "Undo only the transformations made by formatComposeFile; keep user YAML intact."',
        limits: "Same data, not the same text: YAML layout may change.",
    },
    owns: [
        "packages/uncloud/src/compose.ts#unformatComposeFile",
        "packages/uncloud/src/compose.ts#formatComposeFile",
    ],
    histories,
    model: (plan: ComposePlan) => YAML.parse(render(plan), { merge: true }),
    reached,
    driver: (plan: ComposePlan, observe) => {
        const prefix = plan.prefix || undefined;

        try {
            observe(
                "unformatted",
                YAML.parse(
                    unformatComposeFile(formatComposeFile(render(plan), prefix).yaml, prefix),
                    { merge: true },
                ),
            );
        } catch (error) {
            observe("unformatted", { threw: String(error) });
        }
    },
    check: (_plan, observations, expected) =>
        differs("unformatted", "round trip", observations[0]?.value, expected) ?? pass,
    calibrations: [
        {
            name: "a service left prefixed",
            law: "round trip",
            history: { constructed: "an x-base merged into services" },
            corrupt: (trace) =>
                trace.map((observation) => ({
                    ...observation,
                    value: JSON.parse(
                        JSON.stringify(observation.value).replaceAll('"web"', '"p-web"'),
                    ),
                })),
        },
    ],
});

// Texts Compose cannot deploy, each with the check that should refuse it.
const INVALID = [
    "services: [",
    "name: x\n",
    "services: [web]\n",
    "services:\n  1: { image: x }\n",
    "services:\n  ? [a]\n  : { image: x }\n",
    "services:\n  web:\n    image: x\n    configs: [1]\n",
    "services:\n  web:\n    image: x\n    secrets: [1]\n",
    "services:\n  web:\n    image: x\n    configs: 1\n",
    "services:\n  web:\n    image: x\n    secrets: 1\n",
];

oracleProperty({
    id: "compose-prefix/rejects",
    law: {
        statement:
            "For every text that is not YAML, has no services map, names a service with a non-string, or gives a config or secret that is neither a name nor a map, formatComposeFile and unformatComposeFile throw.",
        authority:
            'packages/uncloud/src/compose.ts:482-498 ("Invalid compose YAML", "Compose must contain a services map", "Invalid service name"), :166 and :303 ("Invalid configs entry", "Invalid secrets entry").',
        limits: "Only these nine texts.",
    },
    owns: [
        "packages/uncloud/src/compose.ts#unformatComposeFile",
        "packages/uncloud/src/compose.ts#formatComposeFile",
    ],
    histories: { enumerated: INVALID },
    label: (text: string) => JSON.stringify(text),
    model: () => ({ format: "throws", unformat: "throws" }),
    // Each name is renamed in one visit and a bad file is refused at once: more work shows a lost shortcut.
    work: { ratio: 1 },
    driver: (text: string, observe) => {
        const outcome = (run: () => unknown) => {
            try {
                run();

                return "returns";
            } catch {
                return "throws";
            }
        };

        observe("outcome", {
            format: outcome(() => formatComposeFile(text, "p")),
            unformat: outcome(() => unformatComposeFile(text, "p")),
        });
    },
    check: (_text, observations, expected) =>
        differs("outcome", "rejects", observations[0]?.value, expected) ?? pass,
    calibrations: [
        {
            name: "an invalid file accepted",
            law: "rejects",
            history: { enumerated: 0 },
            corrupt: (trace) =>
                trace.map((observation) => ({
                    ...observation,
                    value: { format: "returns", unformat: "throws" },
                })),
        },
    ],
});
