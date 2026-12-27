import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
    keepEnvValues,
    renameObjects,
    retargetNamespace,
} from "../../packages/kubernetes/src/copy";
import { manifestDatabase, withExternalService } from "../../packages/kubernetes/src/databases";
import { ManifestError, parseManifests } from "../../packages/kubernetes/src/manifests";
import { hideSpecValues } from "../../packages/api/src/secrets";

describe("renameObjects", () => {
    it("renames a database's objects, its selectors and its external Service together", () => {
        const template = readFileSync(
            resolve(import.meta.dirname, "../../templates/postgresql/versions/18/k8s.yaml"),
            "utf8",
        );

        const spec = withExternalService(
            template,
            manifestDatabase(template)!,
            "resource-1",
            "NodePort",
            5432,
        );

        const renamed = renameObjects(spec, "pg-k3f9x2", "clowder-p");
        const [service, statefulSet, external] = parseManifests(renamed);

        expect(renamed).toContain("# Credentials come from .env");
        expect(manifestDatabase(renamed)).toEqual({
            name: "pg-k3f9x2-postgres",
            selector: { "app.kubernetes.io/name": "pg-k3f9x2-postgres" },
            external: "NodePort",
        });
        expect(service).toMatchObject({
            metadata: { name: "pg-k3f9x2-postgres" },
            spec: { selector: { "app.kubernetes.io/name": "pg-k3f9x2-postgres" } },
        });
        expect(statefulSet).toMatchObject({
            metadata: { name: "pg-k3f9x2-postgres" },
            spec: {
                serviceName: "pg-k3f9x2-postgres",
                template: {
                    metadata: { labels: { "app.kubernetes.io/name": "pg-k3f9x2-postgres" } },
                },
                volumeClaimTemplates: [{ metadata: { name: "data" } }],
            },
        });
        expect(external).toMatchObject({
            metadata: { name: "pg-k3f9x2-postgres-external" },
            spec: {
                selector: {
                    "app.kubernetes.io/name": "pg-k3f9x2-postgres",
                    "clowder.run/resource": "resource-1",
                },
            },
        });
    });

    it("renames only names and labels the manifests own", () => {
        const spec = `apiVersion: apps/v1
kind: Deployment
metadata:
    name: web
spec:
    selector:
        matchLabels:
            app: web
    template:
        metadata:
            labels:
                app: web
                tier: frontend
        spec:
            containers:
                - name: web
                  image: nginx
                  envFrom:
                      - configMapRef:
                            name: web-config
                      - secretRef:
                            name: shared-secret
            volumes:
                - name: data
                  persistentVolumeClaim:
                      claimName: data
                - name: shared
                  persistentVolumeClaim:
                      claimName: other-resource-data
---
apiVersion: v1
kind: ConfigMap
metadata:
    name: web-config
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
    name: data
---
apiVersion: v1
kind: Service
metadata:
    name: web
spec:
    selector:
        app: web
        role: api
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
    name: web
spec:
    hostnames: [web.example.com]
    rules:
        - backendRefs:
              - name: web
                port: 80
              - name: elsewhere
                port: 80
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
    name: web
spec:
    defaultBackend:
        service:
            name: web
            port: { number: 80 }
    rules:
        - host: web.example.com
          http:
              paths:
                  - path: /
                    pathType: Prefix
                    backend:
                        service:
                            name: web
                            port: { number: 80 }
`;

        const [deployment, configMap, claim, service, route, ingress] = parseManifests(
            renameObjects(spec, "web-copy-ab12cd", "clowder-p"),
        );

        expect(deployment).toMatchObject({
            metadata: { name: "web-copy-ab12cd-web" },
            spec: {
                selector: { matchLabels: { app: "web-copy-ab12cd-web" } },
                template: {
                    // `tier` is selected by nothing, so it stays.
                    metadata: { labels: { app: "web-copy-ab12cd-web", tier: "frontend" } },
                    spec: {
                        containers: [
                            {
                                name: "web",
                                envFrom: [
                                    { configMapRef: { name: "web-copy-ab12cd-web-config" } },
                                    { secretRef: { name: "shared-secret" } },
                                ],
                            },
                        ],
                        volumes: [
                            {
                                name: "data",
                                persistentVolumeClaim: { claimName: "web-copy-ab12cd-data" },
                            },
                            {
                                name: "shared",
                                persistentVolumeClaim: { claimName: "other-resource-data" },
                            },
                        ],
                    },
                },
            },
        });
        expect(configMap?.metadata.name).toBe("web-copy-ab12cd-web-config");
        expect(claim?.metadata.name).toBe("web-copy-ab12cd-data");
        // `role: api` picks no pod of these manifests, so it isn't theirs to rename.
        expect(service).toMatchObject({
            metadata: { name: "web-copy-ab12cd-web" },
            spec: { selector: { app: "web-copy-ab12cd-web", role: "api" } },
        });
        expect(route).toMatchObject({
            metadata: { name: "web-copy-ab12cd-web" },
            spec: {
                hostnames: ["web.example.com"],
                rules: [
                    {
                        backendRefs: [
                            { name: "web-copy-ab12cd-web", port: 80 },
                            { name: "elsewhere", port: 80 },
                        ],
                    },
                ],
            },
        });
        expect(ingress).toMatchObject({
            metadata: { name: "web-copy-ab12cd-web" },
            spec: {
                defaultBackend: { service: { name: "web-copy-ab12cd-web" } },
                rules: [
                    {
                        http: {
                            paths: [{ backend: { service: { name: "web-copy-ab12cd-web" } } }],
                        },
                    },
                ],
            },
        });
    });

    it("renames matchExpressions values and pull secrets the manifests own", () => {
        const spec = `apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec:
  selector:
    matchExpressions: [{ key: app, operator: In, values: [web] }]
  template:
    metadata: { labels: { app: web } }
    spec:
      imagePullSecrets: [{ name: regcred }, { name: shared }]
      containers: [{ name: web, image: nginx }]
---
apiVersion: v1
kind: Secret
metadata: { name: regcred }
type: kubernetes.io/dockerconfigjson
`;

        const [deployment] = parseManifests(renameObjects(spec, "copy", "clowder-p"));

        expect(deployment).toMatchObject({
            spec: {
                selector: { matchExpressions: [{ values: ["copy-web"] }] },
                template: {
                    metadata: { labels: { app: "copy-web" } },
                    spec: { imagePullSecrets: [{ name: "copy-regcred" }, { name: "shared" }] },
                },
            },
        });
    });

    it("renames a RoleBinding's Role and its ServiceAccounts in the namespace, nothing else", () => {
        const spec = `apiVersion: v1
kind: ServiceAccount
metadata: { name: app }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: reader }
rules: []
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: app-reader }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: reader }
subjects:
  - { kind: ServiceAccount, name: app }
  - { kind: ServiceAccount, name: app, namespace: clowder-p }
  - { kind: ServiceAccount, name: app, namespace: elsewhere }
  - { kind: User, name: app }
  - { kind: ServiceAccount, name: other }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: cluster-reader }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: reader }
subjects: []
`;

        const [, , binding, cluster] = parseManifests(renameObjects(spec, "copy", "clowder-p"));

        expect(binding).toMatchObject({
            metadata: { name: "copy-app-reader" },
            roleRef: { name: "copy-reader" },
            subjects: ["copy-app", "copy-app", "app", "app", "other"].map((name) => ({ name })),
        });
        expect(cluster).toMatchObject({ roleRef: { kind: "ClusterRole", name: "reader" } });
    });

    it("points objects in the old namespace at the new one, and leaves other specs as they are", () => {
        const spec = "kind: ConfigMap\nmetadata:\n  name: web\n  namespace: clowder-a # mine\n";

        expect(retargetNamespace(spec, "clowder-a", "clowder-b")).toBe(
            "kind: ConfigMap\nmetadata:\n  name: web\n  namespace: clowder-b # mine\n",
        );
        expect(retargetNamespace("kind: ConfigMap\n", "clowder-a", "clowder-b")).toBe(
            "kind: ConfigMap\n",
        );
    });

    it("renames affinity and spreading selectors in its namespace with the pods, never a claim's", () => {
        const spec = `apiVersion: apps/v1
kind: StatefulSet
metadata: { name: pg }
spec:
  serviceName: pg
  selector: { matchLabels: { app: pg } }
  template:
    metadata: { labels: { app: pg, group: database } }
    spec:
      affinity:
        podAntiAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            - topologyKey: kubernetes.io/hostname
              namespaceSelector: null
              labelSelector: { matchLabels: { group: database } }
            - topologyKey: kubernetes.io/hostname
              namespaces: [shared]
              labelSelector: { matchLabels: { app: pg } }
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: zone
          whenUnsatisfiable: ScheduleAnyway
          labelSelector: { matchExpressions: [{ key: app, operator: In, values: [pg] }] }
      containers: [{ name: pg, image: postgres }]
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: data }
spec:
  selector: { matchExpressions: [{ key: app, operator: In, values: [pg] }] }
  resources: { requests: { storage: 1Gi } }
`;

        const [statefulSet, claim] = parseManifests(renameObjects(spec, "cp", "clowder-p"));

        expect(statefulSet).toMatchObject({
            spec: {
                template: {
                    metadata: { labels: { app: "cp-pg", group: "cp-database" } },
                    spec: {
                        affinity: {
                            podAntiAffinity: {
                                requiredDuringSchedulingIgnoredDuringExecution: [
                                    { labelSelector: { matchLabels: { group: "cp-database" } } },
                                    { labelSelector: { matchLabels: { app: "pg" } } },
                                ],
                            },
                        },
                        topologySpreadConstraints: [
                            { labelSelector: { matchExpressions: [{ values: ["cp-pg"] }] } },
                        ],
                    },
                },
            },
        });
        expect(claim).toMatchObject({
            spec: { selector: { matchExpressions: [{ values: ["pg"] }] } },
        });
    });

    it("points a RoleBinding's ServiceAccounts in the old namespace at the new one", () => {
        const spec = `apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: app }
roleRef: { kind: Role, name: app }
subjects:
  - { kind: ServiceAccount, name: app, namespace: clowder-a }
  - { kind: ServiceAccount, name: ci, namespace: tools }
`;

        expect(parseManifests(retargetNamespace(spec, "clowder-a", "clowder-b"))[0]).toMatchObject({
            subjects: [{ namespace: "clowder-b" }, { namespace: "tools" }],
        });
    });

    it("refuses names Kubernetes would reject", () => {
        const service = "apiVersion: v1\nkind: Service\nmetadata: { name: game }\nspec: {}\n";

        expect(() => renameObjects(service, "2048-copy-zm9m7f", "clowder-p")).toThrow(
            ManifestError,
        );
        expect(() => renameObjects(service, `a${"b".repeat(60)}`, "clowder-p")).toThrow(
            ManifestError,
        );
        expect(renameObjects(service, "copy", "clowder-p")).toContain("name: copy-game");
        expect(() =>
            renameObjects(
                `kind: CronJob\nmetadata: { name: ${"n".repeat(48)} }\nspec: {}\n`,
                "copy",
                "clowder-p",
            ),
        ).toThrow(ManifestError);
    });

    it("refuses manifests Clowder can't deploy", () => {
        expect(() => renameObjects("kind: Service\n", "copy", "clowder-p")).toThrow(ManifestError);
    });

    it("renames Job, Pod, and YAML alias references without losing isolation", () => {
        const spec = `apiVersion: batch/v1
kind: Job
metadata: { name: migrate }
spec:
  selector:
    matchLabels: &job-labels
      job: migrate
  template:
    metadata:
      labels: *job-labels
    spec:
      serviceAccountName: runner
      containers:
        - name: migrate
          image: app:1
          envFrom: [{ configMapRef: { name: cfg } }]
---
apiVersion: v1
kind: Pod
metadata:
  name: debug
  labels: { app: debug }
spec:
  serviceAccountName: runner
  containers:
    - name: debug
      image: busybox
      envFrom: [{ configMapRef: { name: cfg } }]
---
apiVersion: v1
kind: Service
metadata: { name: debug-svc }
spec:
  selector: { app: debug }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: cfg }
data: { A: "1" }
---
apiVersion: v1
kind: ServiceAccount
metadata: { name: runner }
`;

        const [job, pod, service] = parseManifests(renameObjects(spec, "copy", "clowder-p"));

        expect(job).toMatchObject({
            metadata: { name: "copy-migrate" },
            spec: {
                selector: { matchLabels: { job: "copy-migrate" } },
                template: {
                    metadata: { labels: { job: "copy-migrate" } },
                    spec: {
                        serviceAccountName: "copy-runner",
                        containers: [{ envFrom: [{ configMapRef: { name: "copy-cfg" } }] }],
                    },
                },
            },
        });
        expect(pod).toMatchObject({
            metadata: { name: "copy-debug", labels: { app: "copy-debug" } },
            spec: {
                serviceAccountName: "copy-runner",
                containers: [{ envFrom: [{ configMapRef: { name: "copy-cfg" } }] }],
            },
        });
        expect(service).toMatchObject({
            metadata: { name: "copy-debug-svc" },
            spec: { selector: { app: "copy-debug" } },
        });
    });

    it("preserves quoted literal << keys when the document also uses aliases", () => {
        const spec = `apiVersion: v1
kind: ConfigMap
metadata: { name: cfg }
data:
  sample: &v "hello"
  copy: *v
  "<<": "literal"
`;

        const [configMap] = parseManifests(renameObjects(spec, "copy", "clowder-p"));

        expect(configMap).toMatchObject({
            metadata: { name: "copy-cfg" },
            data: { sample: "hello", copy: "hello", "<<": "literal" },
        });
    });
});

describe("keepEnvValues", () => {
    const deployment = (env: string) =>
        `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  selector:\n    matchLabels:\n      app: web\n  template:\n    metadata:\n      labels:\n        app: web\n    spec:\n      containers:\n        - name: web\n          image: web:2\n          env:\n${env}`;

    it("keeps the fork's values and takes the parent's new entries", () => {
        const parent = deployment(
            "            - name: PASSWORD\n              value: production\n            - name: NEW\n              value: '1'\n",
        );

        const fork = deployment("            - name: PASSWORD\n              value: staging\n");

        const env = parseManifests(keepEnvValues(parent, fork))[0]!.spec;

        expect(env).toMatchObject({
            template: {
                spec: {
                    containers: [
                        {
                            image: "web:2",
                            env: [
                                { name: "PASSWORD", value: "staging" },
                                { name: "NEW", value: "1" },
                            ],
                        },
                    ],
                },
            },
        });
    });
});

describe("file modes", () => {
    const secretPod = (mode: string) => `apiVersion: v1
kind: Pod
metadata:
  name: app
  namespace: from
spec:
  containers:
    - name: app
      image: nginx
  volumes:
    - name: key
      secret:
        secretName: key
        defaultMode: ${mode}
`;

    const modeOf = (spec: string) => parseManifests(spec)[0]?.spec;

    // `mode: 0400` is octal to kubectl; read as decimal, it would open a private key to its group.
    it.each([
        ["0400", 0o400],
        ["0o400", 0o400],
        ["256", 256],
    ])("applies defaultMode %s as %i, also once copied, moved or shown hidden", (mode, applied) => {
        const spec = secretPod(mode);
        const expected = { volumes: [{ secret: { defaultMode: applied } }] };

        expect(modeOf(spec)).toMatchObject(expected);
        expect(modeOf(retargetNamespace(spec, "from", "to"))).toMatchObject(expected);
        expect(modeOf(renameObjects(spec, "copy", "to"))).toMatchObject(expected);

        const hidden = hideSpecValues(
            spec.replace(
                "image: nginx",
                "image: nginx\n      env: [{ name: KEY, value: password }]",
            ),
        );

        expect(hidden).not.toContain("password");
        expect(modeOf(hidden)).toMatchObject(expected);
    });

    it.each(["secret", "configMap", "projected", "downwardAPI"])(
        "reads the modes of a %s volume and its files",
        (source) => {
            const spec = secretPod("0400")
                .replace("secret:", `${source}:`)
                .replace("secretName: key", "items: [{ path: key, mode: 0440 }]");

            expect(modeOf(spec)).toMatchObject({
                volumes: [{ [source]: { defaultMode: 0o400, items: [{ mode: 0o440 }] } }],
            });
        },
    );
});
