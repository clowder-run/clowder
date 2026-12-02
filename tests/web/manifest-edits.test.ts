import { describe, expect, it } from "vite-plus/test";
import {
    addManifestVolume,
    manifestEnvironment,
    manifestRoutes,
    manifestVolumes,
    manifestWorkloads,
    removeManifestMount,
    setManifestEnvironment,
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
        expect(manifestRoutes(spec)).toEqual([{ name: "web", hostnames: ["a.example.com"] }]);

        const next = setRouteHostnames(spec, "web", ["a.example.com", "b.example.com"]);

        expect(manifestRoutes(next)[0]?.hostnames).toEqual(["a.example.com", "b.example.com"]);
        expect(next.startsWith(deployment)).toBe(true);
    });

    it("refuses to leave a route answering every hostname", () => {
        expect(() => setRouteHostnames(spec, "web", [])).toThrow("every hostname");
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
                template: false,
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
            { name: "data", key: "data", size: "1Gi", template: false, mounts: [] },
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
                name: "data",
                key: "StatefulSet/db/data",
                size: "10Gi",
                template: true,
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
