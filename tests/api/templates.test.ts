import { globSync, readdirSync, readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { parseEnv } from "node:util";
import * as v from "valibot";
import { describe, expect, it } from "vite-plus/test";
import YAML from "yaml";
import { postgresService } from "../../packages/uncloud/src/compose-ports";
import { databaseEngines } from "../../packages/api/src/databases";
import {
    expandSecrets,
    fillVariables,
    linkCompanions,
    requiredVariables,
    seedManifestEnv,
    summarizeVersion,
    templates,
} from "../../packages/api/src/templates";
import { formatComposeFile, interpolateCompose } from "../../packages/uncloud/src/compose";
import { VARIABLE_REFERENCE } from "../../packages/config/src/variable-reference";
import { parseManifests } from "../../packages/kubernetes/src/manifests";
import { containerEnv } from "../../packages/kubernetes/src/references";

const renderedSchema = v.object({
    services: v.record(
        v.string(),
        v.looseObject({
            healthcheck: v.optional(v.looseObject({ test: v.array(v.string()) })),
            depends_on: v.optional(
                v.record(v.string(), v.object({ condition: v.optional(v.string()) })),
            ),
        }),
    ),
});

describe("templates", () => {
    it("loads the postgresql template", () => {
        const postgres = templates.find((template) => template.appId === "postgresql");

        expect(postgres).toMatchObject({
            name: "PostgreSQL",
            type: "database",
            engine: "postgresql",
        });
        expect(postgres?.logo).toMatch(/^data:image\/svg\+xml/u);
        expect(postgres?.versions["18"]?.compose).toContain("postgres:18");
        expect(postgres?.versions["18"]?.env).toContain("POSTGRES_PASSWORD={{ 32 }}");
    });

    it("loads every bundled template and summarizes it", () => {
        const seafile = templates.find((template) => template.appId === "seafile");

        expect(seafile?.logo).toMatch(/^data:image\/svg\+xml/u);
        expect(templates.map(({ appId }) => appId)).toEqual(
            expect.arrayContaining(["jellyfin", "postgresql", "seafile"]),
        );

        for (const template of templates) {
            for (const version of Object.values(template.versions)) {
                // The create page keys its lists by these, so a repeat crashes it.
                const { services, secrets, required } = summarizeVersion(version);

                expect(new Set(services.map(({ name }) => name)).size).toBe(services.length);
                expect(new Set(secrets).size).toBe(secrets.length);
                expect(new Set(required).size).toBe(required.length);
            }
        }
    });

    // The app offers the first version: version folders that don't sort newest first by name,
    // like `latest` beside `nightly-heavy-aio`, need a `defaultVersion`.
    it("names an existing default version where folders aren't all numeric", () => {
        for (const { appId, defaultVersion, versions } of templates) {
            const names = Object.keys(versions);

            if (defaultVersion !== undefined)
                expect(names, `${appId} defaultVersion`).toContain(defaultVersion);
            else if (names.length > 1)
                expect(
                    names.every((name) => /^\d/u.test(name)),
                    `${appId} needs a defaultVersion`,
                ).toBe(true);
        }
    });

    it("names the main service after the app", () => {
        const misnamed = templates.flatMap(({ appId, type, versions }) =>
            Object.entries(versions).flatMap(([version, { compose }]) =>
                type === "database" || appId in YAML.parse(compose).services
                    ? []
                    : [`${appId}@${version}`],
            ),
        );

        expect(misnamed).toEqual([]);
    });

    it("gives every service a resource of its own, but for metrics exporters", () => {
        const stacks = templates.flatMap(({ appId, versions }) =>
            Object.entries(versions).flatMap(([version, { companions, ...app }]) =>
                [app, ...Object.values(companions)].flatMap(({ compose }) => {
                    const names = Object.keys(YAML.parse(compose).services);

                    return names.filter((name) => !name.endsWith("-metrics")).length === 1
                        ? []
                        : [`${appId}@${version}: ${names.join(", ")}`];
                }),
            ),
        );

        expect(stacks).toEqual([]);
    });

    // An invalid manifest or a version without a compose file is skipped silently.
    it("loads every folder under templates/", () => {
        const folders = readdirSync(new URL("../../templates", import.meta.url));

        expect(templates.map(({ appId }) => appId).toSorted()).toEqual(folders.toSorted());
    });

    // `.dockerignore` drops every `.env`, so the image only has the template ones it re-includes.
    it("keeps every template .env in the Docker build context", () => {
        const kept = readFileSync(new URL("../../.dockerignore", import.meta.url), "utf8")
            .split("\n")
            .flatMap((line) => (line.startsWith("!templates/") ? [line.slice(1)] : []));

        const dropped = globSync("templates/**/.env").filter(
            (file) => !kept.some((pattern) => matchesGlob(file, pattern)),
        );

        expect(dropped).toEqual([]);
    });

    it("bundles a database template for every engine", () => {
        const engines = templates.flatMap((template) =>
            template.type === "database" ? [template.engine] : [],
        );

        expect(engines.toSorted()).toEqual([...databaseEngines].toSorted());
    });

    it("points the postgresql metrics exporter at the prefixed database service", () => {
        const version = templates.find(({ appId }) => appId === "postgresql")?.versions["18"];
        const env = expandSecrets(version!.env, "abc.uncld.dev");

        const out = YAML.parse(
            formatComposeFile(
                interpolateCompose(version!.compose, env, "a1b2c3d4-e5f6a7b8", "abc.uncld.dev"),
                "a1b2c3d4-e5f6a7b8",
            ).yaml,
        );

        // Cluster monitoring discovers exporters by the `-metrics` service name suffix.
        expect(Object.keys(out.services)).toEqual([
            "a1b2c3d4-e5f6a7b8-postgres",
            "a1b2c3d4-e5f6a7b8-postgres-metrics",
        ]);
        const database = out.services["a1b2c3d4-e5f6a7b8-postgres"].environment;

        expect(out.services["a1b2c3d4-e5f6a7b8-postgres-metrics"].environment).toMatchObject({
            DATA_SOURCE_URI: "a1b2c3d4-e5f6a7b8-postgres.internal:5432/app?sslmode=disable",
            // Same credentials the database is created with, after the same hostname rewrite.
            DATA_SOURCE_USER: database.POSTGRES_USER,
            DATA_SOURCE_PASS: database.POSTGRES_PASSWORD,
        });
    });

    it("points the mariadb metrics exporter at the prefixed database service", () => {
        const version = Object.values(
            templates.find(({ appId }) => appId === "mariadb")?.versions ?? {},
        )[0];

        const env = expandSecrets(version!.env, "abc.uncld.dev");

        const out = YAML.parse(
            formatComposeFile(
                interpolateCompose(version!.compose, env, "a1b2c3d4-e5f6a7b8", "abc.uncld.dev"),
                "a1b2c3d4-e5f6a7b8",
            ).yaml,
        );

        expect(Object.keys(out.services)).toEqual([
            "a1b2c3d4-e5f6a7b8-mariadb",
            "a1b2c3d4-e5f6a7b8-mariadb-metrics",
        ]);
        const exporter = out.services["a1b2c3d4-e5f6a7b8-mariadb-metrics"];

        expect(exporter.command).toContain(
            "--mysqld.address=a1b2c3d4-e5f6a7b8-mariadb.internal:3306",
        );
        expect(exporter.environment.MYSQLD_EXPORTER_PASSWORD).toBe(
            out.services["a1b2c3d4-e5f6a7b8-mariadb"].environment.MARIADB_ROOT_PASSWORD,
        );
    });

    it("renders the jellyfin template with prefixed volumes and the cluster domain", () => {
        const version = templates.find(({ appId }) => appId === "jellyfin")?.versions.latest;

        expect(version && summarizeVersion(version).required).toEqual(["MEDIA_PATH"]);

        const out = formatComposeFile(
            interpolateCompose(
                version!.compose,
                `${version!.env}MEDIA_PATH=/srv/media\n`,
                "a1b2c3d4-e5f6a7b8",
                "abc.uncld.dev",
            ),
            "a1b2c3d4-e5f6a7b8",
        ).yaml;

        expect(out).toContain("- a1b2c3d4-e5f6a7b8-jellyfin.abc.uncld.dev:8096/https");
        expect(out).toContain("- a1b2c3d4-e5f6a7b8-jellyfin_config:/config\n");
        expect(out).toContain("- /srv/media:/media\n");
        expect(out).toContain(
            "JELLYFIN_PublishedServerUrl: https://a1b2c3d4-e5f6a7b8-jellyfin.abc.uncld.dev",
        );
    });

    it("summarizes services and generated secrets", () => {
        expect(
            summarizeVersion({
                compose:
                    "services:\n  app:\n    image: app:1\n    volumes:\n      - data:/data\n      - /anon\n      - { source: logs, target: /logs }\n  worker:\n",
                env: "USER=app\nPASSWORD={{ 32 }}\n# X={{ 8 }}\nKEY = {{uuid}}\n",
            }),
        ).toEqual({
            services: [
                {
                    name: "app",
                    image: "app:1",
                    volumes: [
                        { source: "data", target: "/data" },
                        { source: null, target: "/anon" },
                        { source: "logs", target: "/logs" },
                    ],
                },
                { name: "worker", image: null, volumes: [] },
            ],
            secrets: ["PASSWORD", "KEY"],
            required: [],
        });
    });

    it("finds and fills required variables", () => {
        const env = "HOST=\n  EMAIL = \nUSER=app\n# NOTE=\nKEY={{ 8 }}\n";

        expect(requiredVariables(env)).toEqual(["HOST", "EMAIL"]);
        expect(
            parseEnv(fillVariables(env, { HOST: "a # b", EMAIL: 'it\'s "x" $Y' })),
        ).toMatchObject({ HOST: "a # b", EMAIL: 'it\'s "x" $$Y', USER: "app" });
    });

    it("finds the published postgres TCP port", () => {
        const service = (ports: string) =>
            postgresService(`services:\n  db:\n    image: postgres\n${ports}`);

        expect(service("")).toEqual({ name: "db", published: undefined });
        expect(service("    ports: ['5432']\n")?.published).toBeUndefined();
        expect(service("    x-ports: ['db.example.com:5432/https']\n")?.published).toBeUndefined();
        expect(service("    ports: ['8080:80', '15432:5432']\n")?.published).toEqual({
            target: 5432,
            port: 15432,
            host: undefined,
        });
        expect(service("    x-ports: ['1.2.3.4:6543:5432/tcp@host']\n")?.published).toEqual({
            target: 5432,
            port: 6543,
            host: "1.2.3.4",
        });
        expect(
            service("    ports: [{ target: 5432, published: 5433, protocol: tcp }]\n")?.published,
        ).toEqual({ target: 5432, port: 5433, host: undefined });
        expect(
            service("    ports: [{ target: 5432, published: 5433, protocol: udp }]\n")?.published,
        ).toBeUndefined();
    });

    it("expands each placeholder independently", () => {
        const [a, b, uuid] = expandSecrets("{{ 32 }} {{32}} {{ uuid }}").split(" ");

        expect(a).toMatch(/^[A-Za-z0-9]{32}$/u);
        expect(b).toMatch(/^[A-Za-z0-9]{32}$/u);
        expect(a).not.toBe(b);
        expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
        expect(expandSecrets("{{ HEX 64 }}")).toMatch(/^[0-9a-f]{64}$/u);
        expect(expandSecrets("{{hex 33}}")).toMatch(/^[0-9a-f]{33}$/u);
        expect(() => expandSecrets("{{ 0 }}")).toThrow();
        expect(() => expandSecrets("{{ 257 }}")).toThrow();
    });

    describe.each(
        templates.flatMap(({ appId, versions }) =>
            Object.entries(versions).flatMap(([version, { companions, ...app }]) => [
                { appId, version, resource: "app", files: app },
                ...Object.entries(companions).map(([resource, files]) => ({
                    appId,
                    version,
                    resource,
                    files,
                })),
            ]),
        ),
    )("$appId@$version $resource", ({ appId, resource, files }) => {
        const prefix = "a1b2c3d4-e5f6a7b8";
        const domain = "abc.uncld.dev";

        // Same steps as creating the resource and then deploying it.
        // References to companion resources resolve to a value of their own at deploy time.
        const env = fillVariables(
            expandSecrets(files.env, domain).replaceAll(VARIABLE_REFERENCE, "linked-value"),
            Object.fromEntries(requiredVariables(files.env).map((key) => [key, "required-value"])),
        );

        const compose = expandSecrets(files.compose, domain);

        const rendered = v.parse(
            renderedSchema,
            YAML.parse(
                formatComposeFile(interpolateCompose(compose, env, prefix, domain), prefix).yaml,
            ),
        );

        const services = Object.entries(rendered.services);

        it("only references variables it defines or Clowder provides", () => {
            const builtIns = summarizeVersion(files).services.flatMap(({ name }) => {
                const variable = name.toUpperCase().replaceAll(/[^A-Z0-9_]/gu, "_");

                return [`${variable}_SERVICE_NAME`, `${variable}_INTERNAL_HOST`];
            });

            const defined = new Set([
                ...Object.keys(parseEnv(env)),
                ...builtIns,
                "CLOWDER_PREFIX",
                "CLOWDER_DOMAIN",
            ]);

            // `$$` is an escaped literal `$`, not a reference.
            const referenced = Array.from(
                (compose + env).replaceAll("$$", "").matchAll(/\$\{?([A-Za-z_]\w*)/gu),
                ([, name = ""]) => name,
            );

            expect(referenced.filter((name) => !defined.has(name))).toEqual([]);
        });

        it("follows the template rules", () => {
            expect(compose + env).not.toMatch(/\{\{\s*(?:UUID|DNS|(?:HEX\s+)?\d+)\s*\}\}/iu);

            for (const [, service] of services) {
                expect(service).not.toHaveProperty("env_file");
                expect(service).not.toHaveProperty("container_name");

                // Uncloud only routes HTTP(S) through ingress; TCP and UDP need `@host`.
                for (const port of v.parse(v.optional(v.array(v.string()), []), service["x-ports"]))
                    expect(port).toMatch(/\/https?$|@host$/u);
            }
        });

        it("gives every service a healthcheck", () => {
            const missing = services.flatMap(([name, service]) =>
                service.healthcheck ? [] : [name],
            );

            expect(missing).toEqual(
                // FROM scratch images: nothing inside it can run a probe.
                resource === "app" && ["basedbin", "drizzle-gateway"].includes(appId)
                    ? [`${prefix}-${appId}`]
                    : [],
            );
        });

        it("only waits on services that report health", () => {
            for (const [, service] of services) {
                for (const [target, { condition }] of Object.entries(service.depends_on ?? {})) {
                    if (condition === "service_healthy")
                        expect(rendered.services[target]?.healthcheck).toBeDefined();
                }
            }
        });
    });

    it("only references variables its companion resources define", () => {
        const references = templates.flatMap(({ appId, resources, versions }) =>
            Object.entries(versions).flatMap(([version, { env, compose, companions }]) =>
                Array.from(
                    [env, ...Object.values(companions).map((companion) => companion.env)]
                        .join("\n")
                        .matchAll(VARIABLE_REFERENCE),
                    ([, key = "", name = ""]) => {
                        const companion = key === "app" ? { env, compose } : companions[key];

                        const defined = companion
                            ? [
                                  ...Object.keys(parseEnv(companion.env)),
                                  ...summarizeVersion(companion).services.flatMap(
                                      ({ name: service }) =>
                                          ["INTERNAL_HOST", "SERVICE_NAME"].map(
                                              (builtIn) =>
                                                  `${service.toUpperCase().replaceAll(/[^A-Z0-9_]/gu, "_")}_${builtIn}`,
                                          ),
                                  ),
                                  "CLOWDER_PREFIX",
                              ]
                            : [];

                        return (key === "app" || key in resources) && defined.includes(name)
                            ? null
                            : `${appId}@${version} {{ ${key}.${name} }}`;
                    },
                ),
            ),
        );

        expect(references.filter(Boolean)).toEqual([]);
    });

    it("links companion references to the created resource ids", () => {
        expect(
            linkCompanions("A={{ db.PASSWORD }}:{{ cache.HOST }} {{ 32 }} {{ other.X }}", {
                db: "11111111-1111-4111-8111-111111111111",
                cache: "22222222-2222-4222-8222-222222222222",
            }),
        ).toBe(
            "A={{ 11111111-1111-4111-8111-111111111111.PASSWORD }}:{{ 22222222-2222-4222-8222-222222222222.HOST }} {{ 32 }} {{ other.X }}",
        );
    });

    // Both apps listen on the address in this variable, so our public hostname would crash them.
    it.each([
        ["immich", "IMMICH_HOST"],
        ["trilium", "TRILIUM_HOST"],
    ])("keeps %s's own %s out of its container", (app, key) => {
        const [version] = Object.values(
            templates.find(({ appId }) => appId === app)?.versions ?? {},
        );

        const { services } = YAML.parse(
            interpolateCompose(version!.compose, `${key}=app.example.com\nTZ=Etc/UTC\n`, "p"),
        );

        expect(JSON.stringify(services[app].environment)).not.toContain(`${key}"`);
        expect(JSON.stringify(services[app].environment)).not.toContain(`${key}=`);
    });

    it("expands {{ DNS }} to the cluster domain", () => {
        expect(expandSecrets("HOST=files.{{ DNS }}\nURL=https://{{dns}}", "abc.uncld.dev")).toBe(
            "HOST=files.abc.uncld.dev\nURL=https://abc.uncld.dev",
        );
        expect(() => expandSecrets("HOST={{ DNS }}")).toThrow();
    });
});

describe("Kubernetes templates", () => {
    const kubernetes = templates.flatMap(({ appId, type, resources, versions }) =>
        Object.entries(versions).flatMap(([version, files]) =>
            files.k8s ? [{ appId, type, version, files, companions: Object.keys(resources) }] : [],
        ),
    );

    it("ships the databases", () => {
        expect(kubernetes.map(({ appId }) => appId)).toEqual(
            expect.arrayContaining(["clickhouse", "dragonfly", "postgresql"]),
        );
    });

    it.each(kubernetes)("$appId@$version seeds every env entry and parses", (template) => {
        const { files } = template;

        // Neither works on Kubernetes, so no version with a k8s.yaml may need them.
        expect(template.companions).toEqual([]);
        expect(`${files.k8s}${files.env}`).not.toMatch(/\{\{\s*DNS\s*\}\}/iu);

        const variables = Object.fromEntries(
            requiredVariables(files.env).map((key) => [key, "required-value"]),
        );

        const objects = parseManifests(
            seedManifestEnv(expandSecrets(files.k8s ?? ""), expandSecrets(files.env), variables),
        );

        const unset = containerEnv(objects).flatMap(({ entry }) =>
            entry.value || entry.valueFrom ? [] : [entry.name],
        );

        expect(unset).toEqual([]);

        // A database keeps its data on the volumes its StatefulSet claims.
        if (template.type === "database")
            expect(objects.map(({ kind }) => kind)).toEqual(["Service", "StatefulSet"]);
    });

    it("fills only env entries without a value, from .env or the user's required values", () => {
        const manifests = `apiVersion: v1
kind: Pod
metadata:
    name: app
spec:
    containers:
        - name: app
          image: app
          env:
              - name: PASSWORD # generated
              - name: FIXED
                value: kept
              - name: FROM
                valueFrom: { secretKeyRef: { name: s, key: k } }
              - name: ADMIN
              - name: OTHER
`;

        const seeded = seedManifestEnv(
            manifests,
            `PASSWORD='a#b "c"'\nFIXED=lost\nFROM=lost\nADMIN=\n`,
            { ADMIN: "$admin" },
        );

        expect(containerEnv(parseManifests(seeded)).map(({ entry }) => entry)).toEqual([
            { name: "PASSWORD", value: 'a#b "c"' },
            { name: "FIXED", value: "kept" },
            { name: "FROM", valueFrom: { secretKeyRef: { name: "s", key: "k" } } },
            { name: "ADMIN", value: "$admin" },
            { name: "OTHER" },
        ]);
        expect(seeded).toContain("# generated");
    });
});
