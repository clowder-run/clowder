import { describe, expect, it } from "vite-plus/test";
import { parseAllDocuments } from "yaml";

import {
    imageManifests,
    imageObjectName,
    imageServiceName,
} from "../../apps/web/src/lib/components/canvas/controls/docker-image";

describe("imageServiceName", () => {
    it("ignores a registry port", () => {
        expect(imageServiceName("localhost:5000/team/app:latest")).toBe("app");
    });
});

describe("imageObjectName", () => {
    it("makes a Kubernetes name from any image", () => {
        expect(imageObjectName("ghcr.io/org/my_app.web:1")).toBe("my-app-web");
        // Service names must start with a letter.
        expect(imageObjectName("acme/9to5")).toBe("to5");
    });
});

describe("imageManifests", () => {
    const kinds = (text: string) => parseAllDocuments(text).map((document) => document.get("kind"));

    it("runs just a Deployment when nothing listens", () => {
        expect(kinds(imageManifests("nginx", "web", null, null))).toEqual(["Deployment"]);
    });

    it("routes a hostname through the given Gateway to the Service", () => {
        const text = imageManifests("traefik/whoami", "whoami", 80, {
            hostname: "whoami.example.com",
            gateway: "public",
            gatewayNamespace: "gateways",
        });

        expect(kinds(text)).toEqual(["Deployment", "Service", "HTTPRoute"]);
        // Plain labels, not YAML anchors and aliases.
        expect(text).not.toMatch(/[&*]a1/u);

        const route = parseAllDocuments(text)[2]?.toJS();

        expect(route.spec).toEqual({
            parentRefs: [{ name: "public", namespace: "gateways" }],
            hostnames: ["whoami.example.com"],
            rules: [{ backendRefs: [{ name: "whoami", port: 80 }] }],
        });
    });
});
