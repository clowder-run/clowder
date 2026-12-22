import { parseEnv } from "node:util";
import { describe, expect, it } from "vite-plus/test";

import type { MemberPermissions } from "@clowder/db/api-key-scopes";
import {
    assertNothingHidden,
    assertValuesStayHidden,
    hideEnvValues,
    hideResourceValues,
    hideSpecChanges,
    hideSpecValues,
} from "../../packages/api/src/secrets";
import { accessFor } from "../../packages/api/src/scopes";

const production = { projectId: "p", environmentId: "p" };

const staging = { projectId: "p", environmentId: "s" };

function reader(resources: MemberPermissions["resources"], environments = ["p", "s"]) {
    return accessFor(
        [
            {
                permissions: { resources },
                targets: { scope: "selected", projects: new Map([["p", new Set(environments)]]) },
            },
        ],
        null,
    );
}

describe("hiding values", () => {
    it("keeps a .env's names and references, and drops comments that may hold values", () => {
        const reference = "{{ 1b4e28ba-2fa1-11d2-883f-0016d3cca427.KEY }}";
        const env = `# OLD=hunter2\nA=hunter2\nB='multi\nline hunter2'\nC=\nD='${reference}'\nE='$hunter2'\n`;
        const hidden = hideEnvValues(env);

        expect(hidden).not.toContain("hunter2");
        expect(parseEnv(hidden)).toEqual({
            A: "(hidden)",
            B: "(hidden)",
            C: "",
            D: reference,
            E: "(hidden)",
        });
    });

    it("says which hidden values differ from what runs", () => {
        expect(hideEnvValues("A=2\nB=1\nNEW=1\n", "A=1\nB=1\n")).toBe(
            "A=(hidden, changed)\nB=(hidden)\nNEW=(hidden)\n",
        );

        const spec = (value: string) => `services: { a: { environment: { A: ${value} } } }\n`;

        expect(hideSpecChanges(spec("1"), spec("2"))).toContain("# (hidden, changed)");
        expect(hideSpecChanges(spec("1"), spec("1"))).toBe(hideSpecValues(spec("1")));
    });

    it("answers at once for anchors that multiply or contain themselves", () => {
        const levels = Array.from(
            { length: 12 },
            (_, level) =>
                `x${level + 1}: &a${level + 1} { ${"abcdefghi"
                    .split("")
                    .map((key) => `${key}: *a${level}`)
                    .join(", ")} }`,
        );

        const bomb = [
            "x0: &a0 { a: hunter2 }",
            ...levels,
            "services: { web: { environment: *a12 } }",
        ].join("\n");

        const started = performance.now();

        expect(hideSpecValues(bomb)).not.toContain("hunter2");
        expect(performance.now() - started).toBeLessThan(1000);
        expect(
            hideSpecValues("services: { a: { environment: &e { A: hunter2, B: *e } } }"),
        ).not.toContain("hunter2");
    });

    it.each([
        "services: { a: { image: *nope, environment: { A: hunter2 } } }",
        "%YAML 1.1\n---\nservices: { a: { environment: { A: !!binary aHVudGVyMg== } } }",
        "services: { a: { environment: { A: !!str hunter2, PIN: !!int 123456 } } }",
        "services:\n  a:\n    environment:\n      # OLD: hunter2\n      B: ${X} # was hunter2\n",
        "services: { a: { build: { context: ., args: { TOKEN: hunter2 } } } }",
        "configs: { c: { content: 'password hunter2' } }",
        "kind: List\nitems: [{ kind: Secret, stringData: { a: hunter2 } }]",
        "kind: SecretList\nitems: [{ stringData: { a: hunter2 } }]",
        "kind: Secret\nstringData: { a: $hunter2, b: '${hunter2}' }",
        "kind: ConfigMap\ndata: { 'app.conf': 'password hunter2' }",
        "x: &v { value: hunter2 }\nkind: Pod\nspec: { containers: [{ env: [{ name: A, <<: *v }] }] }",
    ])("hides the value in %j", (spec) => {
        expect(hideSpecValues(spec)).not.toMatch(/hunter2|aHVudGVyMg|123456/u);
    });

    it("leaves labels that only look like an environment", () => {
        const spec =
            "kind: ConfigMap\nmetadata:\n    labels: { environment: production, env: live }\n";

        expect(hideSpecValues(spec)).toBe(spec);
        expect(
            hideSpecValues("services: { a: { labels: { environment: production } } }\n"),
        ).toContain("production");
    });

    it("hides a Compose environment written in any form", () => {
        const spec = [
            "x-shared: &shared",
            "    SHARED: hunter2",
            "x-list: &list",
            "    - LISTED=hunter2",
            "services:",
            "    map:",
            "        image: nginx",
            "        environment:",
            "            <<: *shared",
            "            OWN: hunter2",
            "            FROM_ENV: ${PASSWORD}",
            "            EMPTY:",
            "    list:",
            "        environment:",
            "            - KEY=hunter2",
            "            - PASSED_THROUGH",
            "    alias:",
            "        environment: *shared",
            "    listed:",
            "        environment: *list",
        ].join("\n");

        const hidden = hideSpecValues(spec);

        expect(hidden).not.toContain("hunter2");
        expect(hidden).toContain("OWN: (hidden)");
        expect(hidden).toContain("KEY=(hidden)");
        expect(hidden).toContain("${PASSWORD}");
        expect(hidden).toContain("PASSED_THROUGH");
        expect(hidden).toContain("image: nginx");
    });

    it("hides container env and Secrets in every manifest of a file", () => {
        const spec = [
            "apiVersion: v1",
            "kind: Secret",
            "metadata:",
            "    name: s",
            "    annotations:",
            '        kubectl.kubernetes.io/last-applied-configuration: \'{"a":"hunter2"}\'',
            "data: { password: hunter2 }",
            "stringData:",
            "    other: hunter2",
            "---",
            "apiVersion: apps/v1",
            "kind: Deployment",
            "spec:",
            "    template:",
            "        spec:",
            "            containers:",
            "                - name: app",
            "                  image: nginx",
            "                  env:",
            "                      - { name: A, value: hunter2 }",
            '                      - { name: B, value: "{{ 1b4e28ba-2fa1-11d2-883f-0016d3cca427.KEY }}" }',
            "                      - name: C",
            "                        valueFrom: { secretKeyRef: { name: s, key: password } }",
            "",
        ].join("\n");

        const hidden = hideSpecValues(spec);

        expect(hidden).not.toContain("hunter2");
        expect(hidden.split("\n---\n")).toHaveLength(2);
        expect(hidden).toContain("1b4e28ba-2fa1-11d2-883f-0016d3cca427.KEY");
        expect(hidden).toContain("secretKeyRef");
        expect(hidden).toContain("image: nginx");
    });

    it("leaves a file without values as written, and shows nothing of one it can't read", () => {
        const spec = "services:\n  api:   { image: nginx }   # why\n";

        expect(hideSpecValues(spec)).toBe(spec);
        expect(hideSpecValues("services: [\n  A: hunter2")).toBe("(hidden)");
    });

    it("hides a resource's values only where the caller can't read them", () => {
        const row = {
            ...production,
            id: "r",
            spec: null,
            draftSpec: "services: { a: { environment: { A: hunter2 } } }",
            settings: { env: "A=hunter2", engine: "postgresql" },
            draftConfigFiles: { "nginx.conf": "hunter2" },
        };

        const hidden = hideResourceValues(reader(["read"]), [row]);

        expect(JSON.stringify(hidden)).not.toContain("hunter2");
        expect(hidden).toMatchObject([
            { id: "r", settings: { engine: "postgresql", env: "A=(hidden)\n" } },
        ]);
        expect(hideResourceValues(reader(["read", "secrets"]), row)).toBe(row);
        expect(hideResourceValues(reader(["read", "secrets"], ["s"]), row)).not.toBe(row);
    });

    it("refuses saving a placeholder over the value it hides", () => {
        const text = hideEnvValues("A=hunter2");

        expect(() => assertNothingHidden(reader(["write"]), production, text)).toThrow("hidden");
        expect(() => assertNothingHidden(reader(["write"]), production, "A=1")).not.toThrow();
        expect(() => assertNothingHidden(reader(["secrets"]), production, text)).not.toThrow();
    });

    it("refuses copying values to where the caller could read them", () => {
        const limited = reader(["secrets"], ["s"]);

        expect(() => assertValuesStayHidden(limited, production, staging)).toThrow("hidden");
        expect(() => assertValuesStayHidden(limited, staging, production)).not.toThrow();
        expect(() => assertValuesStayHidden(reader(["write"]), production, staging)).not.toThrow();
    });
});
