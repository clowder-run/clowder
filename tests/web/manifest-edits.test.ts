import { describe, expect, it } from "vite-plus/test";
import { parseAllDocuments } from "yaml";
import {
    manifestVolumes,
    manifestWorkloads,
    storageBytes,
} from "../../packages/kubernetes/src/documents";
import {
    addIngress,
    addManifestVolume,
    addRoute,
    preferredServicePort,
    workloadServicePorts,
    manifestEnvironment,
    manifestLimits,
    manifestRoutes,
    newRouteKind,
    removeManifestClaim,
    removeManifestMount,
    setClaimSize,
    setManifestEnvironment,
    setManifestLimits,
    setRouteHostnames,
} from "../../apps/web/src/lib/components/canvas/panel/manifest-edits";

const deployment = `# Source: chart/templates/web.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  template:
    spec:
      containers:
        - name: web
          image: nginx
          env: # keep
            - name: MODE
              value: production
            - name: TOKEN
              valueFrom:
                secretKeyRef: {name: web, key: token}
`;

const route = `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: {name: web}
spec:
  hostnames: [a.example.com]
`;

const spec = `${deployment}---\n${route}`;

describe("manifest env", () => {
    it("reads literal values and marks referenced ones", () => {
        expect(manifestEnvironment(manifestWorkloads(spec))).toEqual([
            {
                kind: "Deployment",
                workload: "web",
                container: "web",
                key: "MODE",
                value: "production",
            },
            { kind: "Deployment", workload: "web", container: "web", key: "TOKEN", value: null },
        ]);
    });

    it("edits one document and leaves the others as written", () => {
        const next = setManifestEnvironment(spec, "Deployment", "web", "web", "MODE", "8080");

        expect(next).toContain('value: "8080"');
        expect(next).toContain("# Source: chart/templates/web.yaml");
        expect(next.endsWith(`---\n${route}`)).toBe(true);
    });

    it("adds, removes and refuses to overwrite references", () => {
        const added = setManifestEnvironment(spec, "Deployment", "web", "web", "DEBUG", "true");

        expect(added).toContain('- name: DEBUG\n              value: "true"');

        const removed = setManifestEnvironment(
            added,
            "Deployment",
            "web",
            "web",
            "DEBUG",
            undefined,
        );

        expect(removed).not.toContain("DEBUG");
        expect(() =>
            setManifestEnvironment(spec, "Deployment", "web", "web", "TOKEN", "x"),
        ).toThrow("set from a reference");
    });

    it("creates env on a container without any, and on CronJobs", () => {
        const cron = `apiVersion: batch/v1
kind: CronJob
metadata: {name: nightly}
spec:
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - {name: job, image: busybox}
`;

        const next = setManifestEnvironment(cron, "CronJob", "nightly", "job", "A", "1");

        expect(manifestEnvironment(manifestWorkloads(next))).toEqual([
            { kind: "CronJob", workload: "nightly", container: "job", key: "A", value: "1" },
        ]);
    });

    it("refuses manifests Clowder can't deploy", () => {
        expect(() => manifestWorkloads(`${spec}---\n${deployment}`)).toThrow("defined twice");
    });
});

describe("manifest routes", () => {
    it("reads and replaces hostnames", () => {
        expect(manifestRoutes(spec, "clowder-p")).toEqual([
            { kind: "HTTPRoute", name: "web", hostnames: ["a.example.com"], gateways: [] },
        ]);

        const next = setRouteHostnames(spec, "HTTPRoute", "web", [
            "a.example.com",
            "b.example.com",
        ]);

        expect(manifestRoutes(next, "clowder-p")[0]?.hostnames).toEqual([
            "a.example.com",
            "b.example.com",
        ]);
        expect(next.startsWith(deployment)).toBe(true);
    });

    it("names each route's Gateways, in the route's namespace unless it names one", () => {
        const routed = `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: {name: web}
spec:
  parentRefs: [{name: public, namespace: gateways}, {name: local}]
`;

        expect(manifestRoutes(routed, "clowder-p")[0]?.gateways).toEqual([
            "gateways/public",
            "clowder-p/local",
        ]);
    });

    it("refuses to leave a route answering every hostname", () => {
        expect(() => setRouteHostnames(spec, "HTTPRoute", "web", [])).toThrow("every hostname");
    });
});

describe("addRoute", () => {
    const app = `apiVersion: apps/v1
kind: Deployment
metadata: {name: app}
spec:
  template:
    metadata:
      labels: {app: app, tier: web}
    spec:
      containers: [{name: app, image: nginx}]
`;

    const other = `apiVersion: v1
kind: Service
metadata: {name: other}
spec:
  selector: {app: other}
  ports: [{port: 9000}]
`;

    const service = `apiVersion: v1
kind: Service
metadata: {name: app-svc}
spec:
  selector: {app: app}
  ports: [{name: metrics, port: 9090}, {name: http, port: 80}]
`;

    it("routes to the Service port it is given, whatever their order", () => {
        const manifests = `${app}---\n${other}---\n${service}`;

        const next = addRoute(
            manifests,
            "Deployment",
            "app",
            "app.example.com",
            "gateways/public",
            "app-svc",
            80,
        );

        expect(next.startsWith(manifests)).toBe(true);
        expect(parseAllDocuments(next).at(-1)?.toJS()).toEqual({
            apiVersion: "gateway.networking.k8s.io/v1",
            kind: "HTTPRoute",
            metadata: { name: "app" },
            spec: {
                parentRefs: [{ name: "public", namespace: "gateways" }],
                hostnames: ["app.example.com"],
                rules: [{ backendRefs: [{ name: "app-svc", port: 80 }] }],
            },
        });
        expect(manifestRoutes(next, "clowder-p")).toEqual([
            {
                kind: "HTTPRoute",
                name: "app",
                hostnames: ["app.example.com"],
                gateways: ["gateways/public"],
            },
        ]);
        expect(() =>
            addRoute(manifests, "Deployment", "app", "a.example.com", "g/public", "other", 9000),
        ).toThrow("has no port 9000");
    });

    it("offers the selecting Services' ports and prefers the web one", () => {
        const ports = workloadServicePorts(
            `${app}---\n${other}---\n${service}`,
            "Deployment",
            "app",
        );

        expect(ports).toEqual([
            { service: "app-svc", port: 9090, name: "metrics" },
            { service: "app-svc", port: 80, name: "http" },
        ]);
        expect(preferredServicePort(ports)?.port).toBe(80);

        const unnamed = (...numbers: number[]) =>
            numbers.map((port) => ({ service: "s", port, name: undefined }));

        expect(preferredServicePort(unnamed(9090, 8080))?.port).toBe(8080);
        expect(preferredServicePort(unnamed(9090, 9091))?.port).toBe(9090);
    });

    it("offers only TCP ports, so a UDP twin isn't a second choice", () => {
        const dns = `apiVersion: v1
kind: Service
metadata:
  name: app-dns
spec:
  selector:
    app: app
  ports:
    - name: dns-tcp
      port: 53
    - name: dns-udp
      port: 53
      protocol: UDP
`;

        expect(workloadServicePorts(`${app}---\n${dns}`, "Deployment", "app")).toEqual([
            { service: "app-dns", port: 53, name: "dns-tcp" },
        ]);
    });

    it("points at the Manifests tab when no Service selects the workload", () => {
        expect(workloadServicePorts(`${app}---\n${other}`, "Deployment", "app")).toEqual([]);
        expect(() =>
            addRoute(
                `${app}---\n${other}`,
                "Deployment",
                "app",
                "app.example.com",
                "g/public",
                "other",
                9000,
            ),
        ).toThrow("Manifests tab");
    });

    it("refuses a route name that's taken", () => {
        const taken = `${app}---\n${service}---\n${route.replace("name: web", "name: app")}`;

        expect(() =>
            addRoute(taken, "Deployment", "app", "b.example.com", "g/public", "app-svc", 80),
        ).toThrow("already exists");
    });

    it("adds an Ingress of the class to the Service port it is given", () => {
        const manifests = `${app}---\n${other}---\n${service}`;

        const next = addIngress(
            manifests,
            "Deployment",
            "app",
            "app.example.com",
            "traefik",
            "app-svc",
            80,
        );

        expect(next.startsWith(manifests)).toBe(true);
        expect(parseAllDocuments(next).at(-1)?.toJS()).toEqual({
            apiVersion: "networking.k8s.io/v1",
            kind: "Ingress",
            metadata: { name: "app" },
            spec: {
                ingressClassName: "traefik",
                rules: [
                    {
                        host: "app.example.com",
                        http: {
                            paths: [
                                {
                                    path: "/",
                                    pathType: "Prefix",
                                    backend: { service: { name: "app-svc", port: { number: 80 } } },
                                },
                            ],
                        },
                    },
                ],
            },
        });
        expect(manifestRoutes(next, "clowder-p")).toEqual([
            { kind: "Ingress", name: "app", hostnames: ["app.example.com"], gateways: [] },
        ]);
        expect(() =>
            addIngress(manifests, "Deployment", "app", "a.example.com", "traefik", "app-svc", 81),
        ).toThrow("has no port 81");
        expect(() =>
            addIngress(`${app}---\n${other}`, "Deployment", "app", "a.example.com", "t", "x", 80),
        ).toThrow("Manifests tab");

        // An HTTPRoute named after the workload doesn't take the Ingress's name, and vice versa.
        const taken = `${manifests}---\n${route.replace("name: web", "name: app")}`;

        expect(() =>
            addIngress(next, "Deployment", "app", "b.example.com", "traefik", "app-svc", 80),
        ).toThrow("Ingress app already exists");
        expect(
            addIngress(taken, "Deployment", "app", "b.example.com", "traefik", "app-svc", 80),
        ).toContain("kind: Ingress");
    });

    it("adds and removes an Ingress's hosts, copying its paths", () => {
        const ingress = `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: web}
spec:
  rules:
    - host: a.example.com
      http:
        paths: [{path: /, pathType: Prefix, backend: {service: {name: web, port: {number: 80}}}}]
    - http:
        paths: [{path: /, pathType: Prefix, backend: {service: {name: web, port: {number: 80}}}}]
`;

        const added = setRouteHostnames(ingress, "Ingress", "web", [
            "a.example.com",
            "b.example.com",
        ]);

        const rules = parseAllDocuments(added)[0]?.toJS().spec.rules;

        expect(rules.map((rule: { host?: string }) => rule.host)).toEqual([
            "a.example.com",
            undefined,
            "b.example.com",
        ]);
        expect(rules[2].http).toEqual(rules[0].http);

        // The rule without a host isn't a domain, so it stays.
        const removed = setRouteHostnames(added, "Ingress", "web", ["b.example.com"]);

        expect(manifestRoutes(removed, "clowder-p")[0]?.hostnames).toEqual(["b.example.com"]);
        expect(parseAllDocuments(removed)[0]?.toJS().spec.rules).toHaveLength(2);
        expect(() => setRouteHostnames(removed, "Ingress", "web", [])).toThrow("needs a host");
    });

    it("keeps paths another rule aliases when their host is removed", () => {
        const shared = `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: web}
spec:
  rules:
    - host: a.example.com
      http: &paths
        paths: [{path: /, pathType: Prefix, backend: {service: {name: web, port: {number: 80}}}}]
    - host: b.example.com
      http: *paths
`;

        const removed = setRouteHostnames(shared, "Ingress", "web", ["b.example.com"]);
        const rules = parseAllDocuments(removed)[0]?.toJS().spec.rules;

        expect(rules).toEqual([
            {
                host: "b.example.com",
                http: {
                    paths: [
                        {
                            path: "/",
                            pathType: "Prefix",
                            backend: { service: { name: "web", port: { number: 80 } } },
                        },
                    ],
                },
            },
        ]);
    });

    it("gives an Ingress with only a default backend its first host", () => {
        const fallback = `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: {name: web}
spec:
  defaultBackend: {service: {name: web, port: {number: 80}}}
`;

        const added = setRouteHostnames(fallback, "Ingress", "web", ["a.example.com"]);

        expect(parseAllDocuments(added)[0]?.toJS().spec.rules).toEqual([
            {
                host: "a.example.com",
                http: {
                    paths: [
                        {
                            path: "/",
                            pathType: "Prefix",
                            backend: { service: { name: "web", port: { number: 80 } } },
                        },
                    ],
                },
            },
        ]);
        expect(manifestRoutes(added, "clowder-p")[0]?.hostnames).toEqual(["a.example.com"]);
    });

    it("routes through a Gateway when one takes the project's routes, else an Ingress", () => {
        expect(newRouteKind(1, 1)).toBe("HTTPRoute");
        expect(newRouteKind(0, 1)).toBe("Ingress");
        expect(newRouteKind(0, 0)).toBeNull();
    });
});

describe("manifest volumes", () => {
    it("adds a claim and mount, then reuses the claim", () => {
        const added = addManifestVolume(spec, "Deployment", "web", "web", "data", "/data", "1Gi");

        expect(added).toContain("kind: PersistentVolumeClaim");
        expect(added).toContain("strategy:\n    type: Recreate");
        expect(manifestVolumes(added)).toEqual([
            {
                name: "data",
                key: "data",
                size: "1Gi",
                storageClass: undefined,
                template: false,
                owned: true,
                mounts: [{ kind: "Deployment", workload: "web", container: "web", path: "/data" }],
            },
        ]);

        const twice = addManifestVolume(added, "Deployment", "web", "web", "data", "/cache", "5Gi");

        expect(twice.match(/kind: PersistentVolumeClaim/gu)).toHaveLength(1);
        expect(manifestVolumes(twice)[0]?.mounts.map((mount) => mount.path)).toEqual([
            "/data",
            "/cache",
        ]);
        expect(() =>
            addManifestVolume(added, "Deployment", "web", "web", "other", "/data", "1Gi"),
        ).toThrow("already mounts");
    });

    it("keeps a rollout strategy the user wrote", () => {
        const rolling = spec.replace(
            "spec:\n  template:",
            "spec:\n  strategy: {type: RollingUpdate}\n  template:",
        );

        const added = addManifestVolume(
            rolling,
            "Deployment",
            "web",
            "web",
            "data",
            "/data",
            "1Gi",
        );

        expect(added).toContain("strategy: { type: RollingUpdate }");
        expect(added).not.toContain("Recreate");
    });

    it("unmounts, keeping the claim and dropping the unused pod volume", () => {
        const added = addManifestVolume(spec, "Deployment", "web", "web", "data", "/data", "1Gi");
        const removed = removeManifestMount(added, "Deployment", "web", "web", "/data");

        expect(manifestVolumes(removed)).toEqual([
            {
                name: "data",
                key: "data",
                size: "1Gi",
                storageClass: undefined,
                template: false,
                owned: true,
                mounts: [],
            },
        ]);
        expect(removed).not.toContain("volumes:");
        expect(removed).not.toContain("volumeMounts:");
    });

    it("shows StatefulSet claim templates", () => {
        const statefulSet = `apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  template:
    spec:
      containers:
        - name: db
          image: postgres
          volumeMounts: [{name: data, mountPath: /var/lib/postgresql}]
  volumeClaimTemplates:
    - metadata: {name: data}
      spec: {resources: {requests: {storage: 10Gi}}}
`;

        expect(manifestVolumes(statefulSet)).toEqual([
            {
                name: "data-db",
                key: "StatefulSet/db/data",
                size: "10Gi",
                storageClass: undefined,
                template: true,
                owned: true,
                mounts: [
                    {
                        kind: "StatefulSet",
                        workload: "db",
                        container: "db",
                        path: "/var/lib/postgresql",
                    },
                ],
            },
        ]);

        // Another StatefulSet's `data` template is a separate volume with its own key.
        const twins = `${statefulSet}---
${statefulSet.replace("name: db}", "name: cache}")}`;

        expect(manifestVolumes(twins).map((volume) => volume.key)).toEqual([
            "StatefulSet/db/data",
            "StatefulSet/cache/data",
        ]);
    });
});

describe("manifest claims", () => {
    const claim = (name: string, size: string) => `apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: ${name}}
spec:
  storageClassName: fast
  resources: {requests: {storage: ${size}}}
`;

    it("lists a claim it only mounts as not owned", () => {
        // Mounted here, defined by another resource: the added claim's document is dropped.
        const mounted = addManifestVolume(
            deployment,
            "Deployment",
            "web",
            "web",
            "shared",
            "/shared",
            "1Gi",
        ).replace(/---\n[\s\S]*$/u, "");

        expect(manifestVolumes(mounted)).toEqual([
            expect.objectContaining({
                name: "shared",
                owned: false,
                mounts: [
                    { kind: "Deployment", workload: "web", container: "web", path: "/shared" },
                ],
            }),
        ]);
    });

    it("grows a claim but never shrinks it", () => {
        const manifests = `${deployment}---\n${claim("data", "1Gi")}`;

        expect(manifestVolumes(manifests)[0]).toMatchObject({ size: "1Gi", storageClass: "fast" });
        expect(manifestVolumes(setClaimSize(manifests, "data", "2Gi"))[0]?.size).toBe("2Gi");
        expect(() => setClaimSize(manifests, "data", "512Mi")).toThrow("can only grow");
        expect(() => setClaimSize(manifests, "data", "lots")).toThrow("isn't a size");
        expect(storageBytes("1.5Gi")).toBe(1.5 * 2 ** 30);
        expect(storageBytes("2G")).toBe(2e9);
        expect(storageBytes("1Gb")).toBeNull();
    });

    it("drops a claim with every pod volume naming it, wherever its document is", () => {
        const user = addManifestVolume(
            deployment,
            "Deployment",
            "web",
            "web",
            "data",
            "/data",
            "1Gi",
        )
            .replace(/---\n[\s\S]*$/u, "")
            // A second pod volume for the same claim, mounted nowhere, still holds it.
            .replace(
                "persistentVolumeClaim:\n            claimName: data",
                "persistentVolumeClaim:\n            claimName: data\n        - name: idle\n          persistentVolumeClaim:\n            claimName: data",
            );

        const other = claim("other", "1Gi");

        for (const manifests of [
            `# leading\n${claim("data", "1Gi")}---\n${user}---\n${other}`,
            `${user}---\n${claim("data", "1Gi")}---\n${other}`,
            `${user}---\n${other}---\n# last\n${claim("data", "1Gi")}`,
        ]) {
            const removed = removeManifestClaim(manifests, "data");

            expect(manifestVolumes(removed).map((volume) => volume.name)).toEqual(["other"]);
            expect(removed).not.toContain("volumes:");
            expect(removed).not.toContain("volumeMounts:");
            expect(removed).toContain("# Source: chart/templates/web.yaml");
            expect(manifestWorkloads(removed)).toHaveLength(1);
        }

        expect(manifestVolumes(removeManifestClaim(claim("data", "1Gi"), "data"))).toEqual([]);
    });
});

describe("setManifestLimits", () => {
    const web = { kind: "Deployment", workload: "web", container: "web" };

    it("sets a container's limits and removes them again", () => {
        const limited = setManifestLimits(deployment, web, "500m", "512Mi");

        expect(manifestLimits(manifestWorkloads(limited))[0]).toEqual({
            ...web,
            cpus: "500m",
            memory: "512Mi",
        });
        expect(limited).toContain("# keep");

        const cleared = setManifestLimits(limited, web, "", "");

        expect(cleared).not.toContain("resources:");
        expect(manifestLimits(manifestWorkloads(cleared))[0]).toMatchObject({
            cpus: "",
            memory: "",
        });
    });

    it("keeps requests, and refuses limits shared through an anchor", () => {
        const requested = deployment.replace(
            "          image: nginx\n",
            "          image: nginx\n          resources: {requests: {cpu: 100m}, limits: {cpu: 1}}\n",
        );

        expect(setManifestLimits(requested, web, "", "")).toMatch(/requests:.*cpu: 100m/u);
        expect(() =>
            setManifestLimits(requested.replace("limits: {", "limits: &shared {"), web, "2", ""),
        ).toThrow("shares its limits");
        expect(() =>
            setManifestLimits(
                requested
                    .replace("limits: {cpu: 1}", "limits: {cpu: *cpu}")
                    .replace("cpu: 100m", "cpu: &cpu 100m"),
                web,
                "2",
                "",
            ),
        ).toThrow("shares its limits");
        expect(() =>
            setManifestLimits(
                deployment.replace(
                    "          image: nginx\n",
                    "          image: nginx\n          resources: {limits: {cpu: &cpu 1}, requests: {cpu: *cpu}}\n",
                ),
                web,
                "",
                "",
            ),
        ).toThrow("shares its limits");
    });

    it("fills empty blocks, and reads a limit next to an empty one", () => {
        const withResources = (resources: string) =>
            deployment.replace(
                "          image: nginx\n",
                `          image: nginx\n          resources: ${resources}\n`,
            );

        for (const resources of ["", "{limits: }"])
            expect(
                manifestLimits(
                    manifestWorkloads(setManifestLimits(withResources(resources), web, "1", "")),
                )[0],
            ).toMatchObject({ cpus: "1", memory: "" });

        expect(
            manifestLimits(manifestWorkloads(withResources("{limits: {cpu: , memory: 1Gi}}")))[0],
        ).toMatchObject({ cpus: "", memory: "1Gi" });
    });
});
