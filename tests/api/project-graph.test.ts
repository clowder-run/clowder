import { literalImages } from "@clowder/uncloud/compose-images";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { hideSpecValues } from "../../packages/api/src/secrets";
import { manifestVolumes } from "../../packages/kubernetes/src/documents";
import { manifestServices } from "../../packages/kubernetes/src/services";

import {
    buildProjectGraph,
    composeServices,
    type GraphResourceInput,
} from "../../packages/api/src/project-graph";

beforeEach(() => vi.stubEnv("APP_SECRET", "project-graph-test-secret-at-least-32-bytes"));

afterEach(() => vi.unstubAllEnvs());

const api = "11111111-1111-4111-8111-111111111111";

const db = "22222222-2222-4222-8222-222222222222";

const elsewhere = "33333333-3333-4333-8333-333333333333";

const project = "44444444-4444-4444-8444-444444444444";

describe("drawing without values", () => {
    const row = { id: api, slug: "app", environmentId: project, settings: null };

    it("hides a manifest's image that is also a value, but not the workload's name", () => {
        const deployment = (name: string) => `apiVersion: apps/v1
kind: Deployment
metadata: { name: &${name} ${name} }
spec:
  template:
    spec:
      containers:
        - name: main
          image: &${name}-image registry.test/hunter2-${name}
          env: [{ name: SELF, value: *${name} }, { name: IMAGE, value: *${name}-image }, { name: DISK, value: &${name}-disk disk-hunter2 }]
          volumeMounts: [{ name: data, mountPath: /data }]
      volumes: [{ name: data, persistentVolumeClaim: { claimName: *${name}-disk } }]
`;

        // The same text elsewhere doesn't say that the image is it.
        const other =
            "apiVersion: v1\nkind: Service\nmetadata: { name: s, labels: { a: registry.test/hunter2-web } }\n";

        const spec = [deployment("web"), deployment("worker"), other].join("---\n");

        const { resources } = buildProjectGraph(
            [
                {
                    ...row,
                    type: "manifests",
                    spec,
                    draftSpec: spec,
                    visibleSpec: hideSpecValues(spec),
                    deployed: { env: "", prefix: "app" },
                    attempted: null,
                },
            ],
            [],
        );

        expect(JSON.stringify(resources)).not.toContain("hunter2");
        expect(resources[0]).toMatchObject({
            parseError: false,
            changed: false,
            removed: [],
            services: [
                {
                    name: "web",
                    isNew: false,
                    image: "(hidden)",
                    volumes: [expect.stringMatching(/^hidden-/u)],
                },
                { name: "worker", isNew: false, image: "(hidden)" },
            ],
        });
    });

    it("keeps Compose dependencies whose name is also a value", () => {
        const spec =
            "services:\n  db: { image: postgres }\n  api:\n    image: nginx\n    depends_on: [&db db]\n    environment: { HOST: *db }\n";

        const { resources } = buildProjectGraph(
            [
                {
                    ...row,
                    spec: null,
                    draftSpec: spec,
                    visibleSpec: hideSpecValues(spec),
                    deployed: null,
                    attempted: null,
                },
            ],
            [],
        );

        expect(resources[0]?.services).toMatchObject([
            { name: "db" },
            { name: "api", dependsOn: ["db"] },
        ]);
    });
});

describe("composeServices", () => {
    it("reads both depends_on forms and splits named volumes from bind mounts", () => {
        const services = composeServices(`services:
  web:
    image: nginx
    depends_on: [api, missing]
  api:
    depends_on:
      db:
        condition: service_healthy
    volumes:
      - ./config:/etc/api
      - /tmp/cache
  db:
    image: \${DB_IMAGE:-postgres}:\${DB_TAG-18}
    volumes:
      - pg-data:/var/lib/postgresql/data
      - type: volume
        source: wal
        target: /wal
      - type: bind
        source: /srv
        target: /srv
`);

        expect(services).toEqual([
            {
                name: "web",
                image: "nginx",
                dependsOn: ["api"],
                volumes: [],
                binds: [],
                replicas: 1,
            },
            {
                name: "api",
                image: undefined,
                dependsOn: ["db"],
                volumes: [],
                binds: ["./config"],
                replicas: 1,
            },
            {
                name: "db",
                image: "postgres:18",
                dependsOn: [],
                volumes: ["pg-data", "wal"],
                binds: ["/srv"],
                replicas: 1,
            },
        ]);
    });

    it("reads deploy.replicas, counting an unreadable value as one", () => {
        const services = composeServices(`services:
  web:
    deploy:
      replicas: 3
  api:
    deploy:
      replicas: "2"
  worker:
    deploy:
      replicas: lots
`);

        expect(services.map((service) => service.replicas)).toEqual([3, 2, 1]);
    });
});

describe("buildProjectGraph", () => {
    it("keeps references to resources in the same project only", () => {
        const {
            resources: [graph],
        } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: "services:\n  api:\n    image: api\n",
                    draftSpec: null,
                    settings: {
                        env: `DB_URL={{ ${db}.DATABASE_URL }}\nOTHER={{ ${elsewhere}.KEY }}\nSELF={{ ${api}.X }}`,
                    },
                },
                {
                    id: db,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: null,
                    draftSpec: null,
                    settings: null,
                },
            ],
            [],
        );

        expect(graph?.references).toEqual([db]);
        expect(graph?.draftOnly).toBe(false);
    });

    it("falls back to the draft and flags broken specs without failing", () => {
        const {
            resources: [draft, broken],
        } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: null,
                    draftSpec: "services:\n  api: {}\n",
                    settings: null,
                },
                {
                    id: db,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: "services: [",
                    draftSpec: null,
                    settings: null,
                },
            ],
            [],
        );

        expect(draft).toMatchObject({ draftOnly: true, parseError: false });
        expect(draft?.services.map((service) => service.name)).toEqual(["api"]);
        expect(broken).toMatchObject({ parseError: true, services: [] });
    });

    it("stages a deletion as a change that removes every deployed service", () => {
        const spec = "services:\n  api: {}\n  worker: {}\n";

        const {
            resources: [graph],
        } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: { env: "", prefix: "app" },
                    attempted: { spec, env: "", prefix: "", failed: false },
                    spec,
                    draftSpec: spec,
                    pendingDelete: true,
                    settings: null,
                },
            ],
            [],
        );

        expect(graph).toMatchObject({
            changed: true,
            pendingDelete: true,
            removed: ["api", "worker"],
        });
    });
});

describe("buildProjectGraph logos", () => {
    it("matches images a template runs under its own name, once per template", () => {
        const template = {
            appId: "seafile",
            logo: "data:image/svg+xml,seafile",
            versions: {
                pro: {
                    compose:
                        "services:\n  db:\n    image: mariadb:10.11\n  app:\n    image: seafileltd/seafile-pro-mc:13\n",
                    env: "",
                },
            },
        };

        const { resources, logos } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: "services:\n  db:\n    image: mariadb\n  seafile:\n    image: ${IMAGE:-seafileltd/seafile-pro-mc:13.0-latest}\n",
                    draftSpec: null,
                    settings: null,
                },
            ],
            [template],
        );

        expect(resources[0]?.services.map((service) => service.template)).toEqual([
            undefined,
            "seafile",
        ]);
        expect(logos).toEqual({ seafile: "data:image/svg+xml,seafile" });
    });
});

describe("buildProjectGraph domains", () => {
    it("lists each service's public HTTP hostnames, not raw host ports", () => {
        const { resources } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: "services:\n  web:\n    image: nginx\n    x-ports:\n      - app.example.com:80/https\n      - 5432:5432/tcp@host\n  db:\n    image: postgres\n",
                    draftSpec: null,
                    settings: null,
                },
            ],
            [],
        );

        expect(resources[0]?.services.map((service) => service.domains)).toEqual([
            ["app.example.com"],
            [],
        ]);
    });

    it("lists hostless HTTP ports at the prefixed service on the cluster domain", () => {
        const { resources } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: "services:\n  web:\n    image: nginx\n    x-ports:\n      - 80/https\n",
                    draftSpec: null,
                    settings: null,
                },
            ],
            [],
            "abc123.uncld.dev",
        );

        expect(resources[0]?.services[0]?.domains).toEqual(["graph-k3f9x2-web.abc123.uncld.dev"]);
    });

    it("lists hostnames from Variables built on built-in variables", () => {
        const { resources } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: "services:\n  web:\n    image: nginx\n    x-ports:\n      - ${HOST}:3000/https\n",
                    draftSpec: null,
                    settings: { env: "HOST=${WEB_SERVICE_NAME}.${CLOWDER_DOMAIN}\n" },
                },
            ],
            [],
            "abc123.uncld.dev",
        );

        expect(resources[0]?.services[0]?.domains).toEqual(["graph-k3f9x2-web.abc123.uncld.dev"]);
    });

    it("lists x-caddy site addresses resolved through the .env", () => {
        const { resources } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: 'services:\n  web:\n    image: nginx\n    x-caddy: |\n      ${HOST:?Variable is not set} {\n        handle_path /api/* {\n          reverse_proxy {{upstreams "api" 80}}\n        }\n        reverse_proxy {{upstreams 80}}\n      }\n',
                    draftSpec: null,
                    settings: { env: "HOST=files.example.com\n" },
                },
            ],
            [],
        );

        expect(resources[0]?.services.map((service) => service.domains)).toEqual([
            ["files.example.com"],
        ]);
    });

    it("resolves volume mounts through the .env", () => {
        const { resources } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: 'services:\n  db:\n    image: mariadb\n    volumes:\n      - "${DB_VOLUME:-/opt/db}:/var/lib/mysql"\nvolumes:\n  db-data: {}\n',
                    draftSpec: null,
                    settings: { env: "DB_VOLUME=db-data\n" },
                },
            ],
            [],
        );

        expect(resources[0]?.services[0]?.volumes).toEqual(["db-data"]);
        expect(resources[0]?.volumes).toEqual([
            {
                name: "db-data",
                services: ["db"],
                mounts: [{ service: "db", target: "/var/lib/mysql" }],
            },
        ]);
    });
});

describe("buildProjectGraph staged edits", () => {
    it("shows the draft, flags services that are not deployed yet, and marks the resource changed", () => {
        const {
            resources: [graph],
        } = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "graph-k3f9x2",
                    environmentId: project,
                    deployed: null,
                    attempted: null,
                    spec: "services:\n  web:\n    image: nginx\n",
                    draftSpec: "services:\n  web:\n    image: nginx\n  db:\n    image: postgres\n",
                    settings: null,
                },
            ],
            [],
        );

        expect(graph?.services.map((service) => [service.name, service.isNew])).toEqual([
            ["web", false],
            ["db", true],
        ]);
        expect(graph?.changed).toBe(true);
    });

    describe("staged changes", () => {
        const spec = "services:\n  web:\n    image: nginx\n  worker:\n    image: busybox\n";

        // Deployed with the default prefix and the given `.env`.
        const deployedRow = (env: string, overrides: Partial<GraphResourceInput> = {}) => ({
            id: api,
            slug: "api-k3f9x2",
            environmentId: project,
            spec,
            draftSpec: spec,
            settings: { env },
            deployed: { env, prefix: "api-k3f9x2" },
            attempted: null,
            ...overrides,
        });

        const graphOf = (row: ReturnType<typeof deployedRow>) =>
            buildProjectGraph([row], []).resources[0];

        it("has nothing to apply when the live deploy matches the saved resource", () => {
            expect(graphOf(deployedRow("A=1"))).toMatchObject({ changed: false, removed: [] });
        });

        it("counts a variable edit as a change", () => {
            const row = deployedRow("A=1");

            expect(graphOf({ ...row, settings: { env: "A=2" } })?.changed).toBe(true);
        });

        it("counts an edit of a variable it reads from another resource, however far away", () => {
            const [database, app, viewer, other] = [1, 2, 3, 4].map(
                (digit) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`,
            );

            const row = (id: string, env: string, saved = env) => ({
                ...deployedRow(env),
                id,
                attempted: { spec, env, prefix: "api-k3f9x2", failed: false },
                settings: { env: saved },
            });

            const changed = (password: string) =>
                buildProjectGraph(
                    [
                        row(database!, "PASSWORD=old\nNAME=app", `PASSWORD=${password}\nNAME=app`),
                        row(
                            app!,
                            `DB_PASSWORD={{ ${database}.PASSWORD }}\nURL=db://:\${DB_PASSWORD}@db`,
                        ),
                        row(viewer!, `DATABASE_URL={{ ${app}.URL }}`),
                        row(other!, `DB_NAME={{ ${database}.NAME }}`),
                    ],
                    [],
                )
                    .resources.filter((resource) => resource.changed)
                    .map((resource) => resource.id);

            expect(changed("new")).toEqual([database, app, viewer]);
            expect(changed("old")).toEqual([]);
        });

        it("counts a never-deployed resource as a change", () => {
            expect(graphOf(deployedRow("", { spec: null, deployed: null }))?.changed).toBe(true);
        });

        it("lists a renamed or deleted service as removed", () => {
            const row = deployedRow("", {
                draftSpec: "services:\n  app:\n    image: nginx\n  worker:\n    image: busybox\n",
            });

            expect(graphOf(row)).toMatchObject({ changed: true, removed: ["web"] });
        });

        it("has nothing to apply once a deploy shipped the draft, even if it failed", () => {
            const draftSpec = "services:\n  app:\n    image: nginx\n";

            const row = deployedRow("A=2", {
                draftSpec,
                deployed: { env: "A=1", prefix: "api-k3f9x2" },
                attempted: { spec: draftSpec, env: "A=2", prefix: "api-k3f9x2", failed: false },
            });

            // What runs is still the last ready deploy, so its services are still the ones removed.
            expect(graphOf(row)).toMatchObject({ changed: false, removed: ["web", "worker"] });
            expect(graphOf({ ...row, settings: { env: "A=3" } })?.changed).toBe(true);
        });

        it("stages a pull while the draft keeps the image it's for", () => {
            const attempted = { spec, env: "", prefix: "api-k3f9x2", failed: false };
            const { service, image: from } = literalImages(spec)[0]!;

            const changed = (image: string) =>
                graphOf(deployedRow("", { draftPulls: [{ service, from: image }], attempted }))
                    ?.changed;

            expect(changed(from)).toBe(true);
            expect(changed("other")).toBe(false);
        });

        it("stages an edited Git config file until a deploy ships it, committed or not", () => {
            const attempted = { spec, env: "", prefix: "api-k3f9x2", failed: false };
            const draftConfigFiles = { "./site.css": "edited\n" };

            expect(graphOf(deployedRow("", { draftConfigFiles, attempted }))?.changed).toBe(true);

            // Deployed as an override: still uncommitted, but nothing left to apply.
            const shipped = deployedRow("", {
                draftConfigFiles,
                attempted: { ...attempted, configFiles: draftConfigFiles },
            });

            expect(graphOf(shipped)?.changed).toBe(false);
        });

        it("stages reverting a deployed Git config override", () => {
            const attempted = {
                spec,
                env: "",
                prefix: "api-k3f9x2",
                configFiles: { "./site.css": "override\n" },
                failed: false,
            };

            expect(
                graphOf(
                    deployedRow("", {
                        draftConfigFiles: { "./site.css": "branch\n" },
                        attempted,
                    }),
                )?.changed,
            ).toBe(true);
        });

        it("stages removing an override a deploy shipped", () => {
            const attempted = {
                spec,
                env: "",
                prefix: "api-k3f9x2",
                configFiles: { "./site.css": "override\n" },
                configOverrides: ["./site.css"],
                failed: false,
            };

            expect(graphOf(deployedRow("", { draftConfigFiles: null, attempted }))?.changed).toBe(
                true,
            );
        });

        it("does not stage a removed override when the branch now matches it", () => {
            const attempted = {
                spec,
                env: "",
                prefix: "api-k3f9x2",
                configFiles: { "./site.css": "branch\n" },
                configOverrides: ["./site.css"],
                failed: false,
            };

            expect(
                graphOf(
                    deployedRow("", {
                        draftConfigFiles: null,
                        branchConfigFiles: { "./site.css": "branch\n" },
                        attempted,
                    }),
                )?.changed,
            ).toBe(false);
        });

        it("keeps a failed deploy's unfinished removals staged so Apply retries the cleanup", () => {
            const draftSpec = "services:\n  app:\n    image: nginx\n";

            const row = deployedRow("A=2", {
                draftSpec,
                deployed: { env: "A=1", prefix: "api-k3f9x2" },
                attempted: { spec: draftSpec, env: "A=2", prefix: "api-k3f9x2", failed: true },
            });

            expect(graphOf(row)).toMatchObject({ changed: true, removed: ["web", "worker"] });
            // Nothing left to remove, so a failed deploy of the same draft is not staged again.
            expect(graphOf({ ...row, spec: draftSpec })).toMatchObject({
                changed: false,
                removed: [],
            });
        });

        it("does not list a service moved into another resource as removed", () => {
            const draftSpec = "services:\n  web:\n    image: nginx\n";

            const row = deployedRow("", {
                draftSpec,
                attempted: { spec: draftSpec, env: "", prefix: "api-k3f9x2", failed: true },
            });

            const owner = deployedRow("", {
                id: db,
                spec: "services:\n  worker:\n    image: busybox\n",
            });

            expect(buildProjectGraph([row, owner], []).resources[0]).toMatchObject({
                changed: false,
                removed: [],
            });
        });

        it("has nothing to apply once a never-deployed resource's first deploy is shipped", () => {
            const row = deployedRow("", {
                spec: null,
                deployed: null,
                attempted: { spec, env: "", prefix: "api-k3f9x2", failed: false },
            });

            expect(graphOf(row)?.changed).toBe(false);
        });

        it("replaces every service when the prefix setting changes", () => {
            const row = deployedRow("", { settings: { env: "", prefixNames: false } });

            expect(graphOf(row)).toMatchObject({ changed: true, removed: ["web", "worker"] });
        });
    });
});

describe("Kubernetes manifests on the canvas", () => {
    const manifests = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  selector:
    matchLabels: { app: web }
  template:
    metadata:
      labels: { app: web, tier: front }
    spec:
      containers:
        - name: main
          image: traefik/whoami:v1.10
---
apiVersion: v1
kind: Service
metadata:
  name: web-svc
spec:
  selector: { app: web }
  ports: [{ port: 80 }]
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: web
spec:
  hostnames: [web.example.com]
  rules:
    - backendRefs: [{ name: web-svc, port: 80 }]
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
spec:
  selector:
    matchLabels: { app: db }
  serviceName: db
  template:
    metadata:
      labels: { app: db }
    spec:
      containers:
        - name: main
          image: postgres:18
`;

    it("reads replicas, counting null or none as one without dropping the workload", () => {
        const spec = manifests
            .replace(
                "  selector:\n    matchLabels: { app: web }",
                "  replicas: 3\n  selector:\n    matchLabels: { app: web }",
            )
            .replace("  serviceName: db", "  serviceName: db\n  replicas: null");

        expect(
            manifestServices(spec, "ns").map(({ name, replicas }) => ({ name, replicas })),
        ).toEqual([
            { name: "web", replicas: 3 },
            { name: "db", replicas: 1 },
        ]);
    });

    it("reads an Ingress's hosts as the domains of the workloads its Services select", () => {
        const ingress = `
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
spec:
  defaultBackend: { service: { name: db, port: { number: 5432 } } }
  rules:
    - host: shop.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend: { service: { name: web-svc, port: { number: 80 } } }
    - host: other.example.com
    - host: api.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend: { service: { name: web-svc, port: { number: 80 } } }
    - host: api.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend: { service: { name: web-svc, port: { number: 80 } } }
`;

        const spec = manifests
            .replace(/---\napiVersion: gateway[\s\S]*?---\n/u, "---\n")
            .concat(
                ingress,
                "---\napiVersion: v1\nkind: Service\nmetadata:\n  name: db\nspec:\n  selector: { app: db }\n",
            );

        expect(
            manifestServices(spec, "ns").map(({ name, domains }) => ({ name, domains })),
        ).toEqual([
            { name: "web", domains: ["shop.example.com", "api.example.com"] },
            { name: "db", domains: ["other.example.com"] },
        ]);
    });

    it("draws workloads with their image, routed hostnames and Service DNS once deployed", () => {
        const input: GraphResourceInput = {
            id: api,
            slug: "web-k3f9x2",
            environmentId: project,
            type: "manifests",
            deployed: null,
            attempted: null,
            spec: null,
            draftSpec: manifests,
            settings: null,
        };

        const [draft] = buildProjectGraph([input], []).resources;

        expect(draft?.parseError).toBe(false);
        expect(draft?.services).toEqual([
            expect.objectContaining({
                name: "web",
                image: "traefik/whoami:v1.10",
                domains: ["web.example.com"],
                internalHostname: null,
            }),
            expect.objectContaining({ name: "db", image: "postgres:18", domains: [] }),
        ]);

        const [deployed] = buildProjectGraph(
            [{ ...input, spec: manifests, deployed: { env: "", prefix: "web-k3f9x2" } }],
            [],
        ).resources;

        expect(deployed?.services[0]?.internalHostname).toBe(
            `web-svc.clowder-${project}.svc.cluster.local`,
        );
        expect(deployed?.services[0]?.isNew).toBe(false);
    });

    it("draws claims, a claim template once, and a claim another resource defines", () => {
        const spec = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  template:
    spec:
      containers:
        - name: main
          image: nginx
          volumeMounts:
            - { name: uploads, mountPath: /uploads }
            - { name: shared, mountPath: /shared }
            - { name: cache, mountPath: /cache }
      volumes:
        - { name: uploads, persistentVolumeClaim: { claimName: uploads } }
        - { name: shared, persistentVolumeClaim: { claimName: db-backups } }
        - { name: cache, emptyDir: {} }
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: uploads
spec:
  resources: { requests: { storage: 5Gi } }
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
spec:
  replicas: 3
  template:
    spec:
      containers:
        - name: main
          image: postgres:18
          volumeMounts: [{ name: data, mountPath: /var/lib/postgresql }]
  volumeClaimTemplates:
    - metadata: { name: data }
      spec: { resources: { requests: { storage: 10Gi } } }
`;

        const [graph] = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "web-k3f9x2",
                    environmentId: project,
                    type: "manifests",
                    deployed: null,
                    attempted: null,
                    spec: null,
                    draftSpec: spec,
                    settings: null,
                },
            ],
            [],
        ).resources;

        expect(graph?.volumes).toEqual([
            {
                name: "uploads",
                services: ["web"],
                mounts: [{ service: "web", target: "/uploads" }],
            },
            {
                name: "data-db",
                services: ["db"],
                mounts: [{ service: "db", target: "/var/lib/postgresql" }],
            },
            {
                name: "db-backups",
                services: ["web"],
                mounts: [{ service: "web", target: "/shared" }],
            },
        ]);
        expect(graph?.services.map((service) => service.volumes)).toEqual([
            ["uploads", "db-backups"],
            ["data-db"],
        ]);
        expect(
            manifestVolumes(spec).map(({ name, size, owned }) => ({ name, size, owned })),
        ).toEqual([
            { name: "uploads", size: "5Gi", owned: true },
            { name: "data-db", size: "10Gi", owned: true },
            { name: "db-backups", size: "", owned: false },
        ]);
    });

    it("draws an imported CronJob as its card's service, with its domains and claims", () => {
        const spec = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: nightly
  namespace: shop
spec:
  schedule: "0 3 * * *"
  jobTemplate:
    spec:
      template:
        metadata:
          labels: { app: nightly }
        spec:
          containers:
            - name: main
              image: busybox:1.37
              volumeMounts: [{ name: reports, mountPath: /reports }]
          volumes:
            - { name: reports, persistentVolumeClaim: { claimName: reports } }
---
apiVersion: v1
kind: Service
metadata:
  name: nightly
  namespace: shop
spec:
  selector: { app: nightly }
  ports: [{ port: 80 }]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: nightly
  namespace: shop
spec:
  rules:
    - host: reports.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend: { service: { name: nightly, port: { number: 80 } } }
`;

        const row: GraphResourceInput = {
            id: api,
            slug: "nightly",
            environmentId: project,
            type: "manifests",
            imported: true,
            deployed: null,
            attempted: null,
            spec,
            draftSpec: null,
            settings: null,
        };

        const [imported] = buildProjectGraph([row], []).resources;

        expect(imported?.services).toEqual([
            expect.objectContaining({
                name: "nightly",
                image: "busybox:1.37",
                domains: ["reports.example.com"],
                internalHostname: "nightly.shop.svc.cluster.local",
                isNew: false,
                volumes: ["reports"],
            }),
        ]);
        expect(imported?.volumes).toEqual([
            {
                name: "reports",
                services: ["nightly"],
                mounts: [{ service: "nightly", target: "/reports" }],
            },
        ]);

        // In manifests Clowder deploys, CronJobs still aren't drawn as services.
        const [own] = buildProjectGraph([{ ...row, imported: false }], []).resources;

        expect(own?.services).toEqual([]);
        expect(own?.volumes).toEqual([{ name: "reports", services: [], mounts: [] }]);
    });

    it("flags manifests it can't read instead of failing the graph", () => {
        const [graph] = buildProjectGraph(
            [
                {
                    id: api,
                    slug: "web-k3f9x2",
                    environmentId: project,
                    type: "manifests",
                    deployed: null,
                    attempted: null,
                    spec: null,
                    draftSpec: "kind: [",
                    settings: null,
                },
            ],
            [],
        ).resources;

        expect(graph?.parseError).toBe(true);
    });
});
