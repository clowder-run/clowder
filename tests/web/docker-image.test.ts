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
            kind: "HTTPRoute",
            hostname: "whoami.example.com",
            gateway: "gateways/public",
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

    it("routes a hostname through an Ingress of the given class to the Service", () => {
        const text = imageManifests("traefik/whoami", "whoami", 80, {
            kind: "Ingress",
            hostname: "whoami.example.com",
            ingressClass: "traefik",
        });

        expect(kinds(text)).toEqual(["Deployment", "Service", "Ingress"]);

        const ingress = parseAllDocuments(text)[2]?.toJS();

        expect(ingress.spec.ingressClassName).toBe("traefik");
        expect(ingress.spec.rules[0].host).toBe("whoami.example.com");
        expect(ingress.spec.rules[0].http.paths[0].backend).toEqual({
            service: { name: "whoami", port: { number: 80 } },
        });
        // HTTPS stays with the controller's default certificate.
        expect(ingress.spec.tls).toBeUndefined();
    });
});
