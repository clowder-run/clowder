import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import { composeVariables } from "@clowder/uncloud/compose";
import { previewCompose } from "@clowder/uncloud/preview";

describe("previewCompose", () => {
    it("drops what would collide with the original environment", () => {
        const compose = `x-base: &base
  x-caddy: |
    shop.example.com { reverse_proxy {{upstreams 80}} }
services:
  web:
    <<: *base
    image: web
    x-ports: ["5432:5432@host", "shop.example.com:8080/https", "www.example.com:9000/https"]
  api:
    image: api
    ports: ["3000:3000"]
    x-ports: ["\${HOST:-a.com}:\${PORT:-80}/http"]
volumes:
  data: { name: production-data }
  shared: { name: nas, external: true }
`;

        const preview = previewCompose(compose);
        const { services, volumes } = parse(preview, { merge: true });

        expect(JSON.stringify(services)).not.toContain("example.com");
        expect(services.web).not.toHaveProperty("x-caddy");
        expect(services.web["x-ports"]).toEqual([
            "${WEB_SERVICE_NAME}.${CLOWDER_DOMAIN}:8080/https",
            "${WEB_SERVICE_NAME}-p2.${CLOWDER_DOMAIN}:9000/https",
        ]);
        expect(services.api["x-ports"]).toEqual([
            "${API_SERVICE_NAME}.${CLOWDER_DOMAIN}:${PORT:-80}/http",
        ]);
        expect(services.api).not.toHaveProperty("ports");
        expect(volumes).toEqual({ data: {}, shared: { name: "nas", external: true } });
        expect(previewCompose(preview)).toBe(preview);
    });

    it("keeps a way in for a service only a Caddy config served", () => {
        const { services } = parse(
            previewCompose(`services:
  web:
    image: web
    x-caddy: |
      web.example.com {
        reverse_proxy /ws/* {{upstreams "editor" 3000}}
        reverse_proxy {{upstreams 8000}}
      }
  editor: { image: editor }
`),
        );

        expect(services.web).toEqual({
            image: "web",
            "x-ports": ["${WEB_SERVICE_NAME}.${CLOWDER_DOMAIN}:8000/https"],
        });
        expect(services.editor).toEqual({ image: "editor" });
    });

    it("gives services that share a port list hostnames of their own", () => {
        const { services } = parse(
            previewCompose(
                "x-p: &p [a.com:80/https]\nservices:\n  a:\n    x-ports: *p\n  b:\n    x-ports: *p\n",
            ),
        );

        expect(services.a["x-ports"]).toEqual(["${A_SERVICE_NAME}.${CLOWDER_DOMAIN}:80/https"]);
        expect(services.b["x-ports"]).toEqual(["${B_SERVICE_NAME}.${CLOWDER_DOMAIN}:80/https"]);
    });

    it("sees through anchors, aliases and merges", () => {
        const { services, volumes } = parse(
            previewCompose(`x-v: &v { name: production-data }
x-p: &p ["3000:3000"]
x-s: &s
  image: web
  ports: *p
  x-ports: &x [shop.example.com:80/https]
services:
  web: *s
  api:
    <<: *s
    labels: { quoted: "0123" }
  other: { x-ports: *x }
volumes:
  data: *v
  merged: { <<: *v }
  variable: { name: nas, external: "\${SHARED:-true}" }
`),
        );

        for (const [key, service] of Object.entries(services)) {
            expect(service).toMatchObject({
                "x-ports": [`\${${key.toUpperCase()}_SERVICE_NAME}.\${CLOWDER_DOMAIN}:80/https`],
            });
            expect(service).not.toHaveProperty("ports");
        }

        expect(services.api.labels.quoted).toBe("0123");
        expect(volumes).toEqual({
            data: {},
            merged: {},
            variable: { name: "nas", external: "${SHARED:-true}" },
        });
    });

    it("never gives a port the hostname of another service", () => {
        const { services } = parse(
            previewCompose(
                "services:\n  web: { x-ports: [a.com:80/https, b.com:81/https, c.com:82/https] }\n  web-p2: { x-ports: [d.com:80/https] }\n",
            ),
        );

        expect(services.web["x-ports"]).toEqual([
            "${WEB_SERVICE_NAME}.${CLOWDER_DOMAIN}:80/https",
            "${WEB_SERVICE_NAME}-p3.${CLOWDER_DOMAIN}:81/https",
            "${WEB_SERVICE_NAME}-p4.${CLOWDER_DOMAIN}:82/https",
        ]);
        expect(services["web-p2"]["x-ports"]).toEqual([
            "${WEB_P2_SERVICE_NAME}.${CLOWDER_DOMAIN}:80/https",
        ]);
    });

    it("keeps ports written as any Variable expression", () => {
        for (const port of ["$PORT", "${PORT:?}", "${PORT:?set it}", "${PORT:-${OTHER:-80}}"])
            expect(
                parse(
                    previewCompose(
                        `services: { web: { x-ports: ['${"${HOST:-a.com}"}:${port}/https'] } }`,
                    ),
                ).services.web["x-ports"],
            ).toEqual([`\${WEB_SERVICE_NAME}.\${CLOWDER_DOMAIN}:${port}/https`]);
    });

    it("leaves files with impossible aliases to whoever deploys them", () => {
        for (const compose of ["services:\n  a: &a { b: *a }\n", "services: { a: *gone }\n"])
            expect(previewCompose(compose)).toBe(compose);
    });

    it("gives the app its preview's public domain", () => {
        const spec = previewCompose(
            "services:\n  web:\n    x-ports: [shop.example.com:80/https]\n",
        );

        expect(composeVariables(spec, "", "web-x1", "c.uncld.dev").WEB_PUBLIC_DOMAIN).toBe(
            "web-x1-web.c.uncld.dev",
        );
    });

    it("leaves other files exactly as written", () => {
        for (const compose of ["", "services: [", "services:\n  web:   { image: 'web' } # kept\n"])
            expect(previewCompose(compose)).toBe(compose);
    });
});
