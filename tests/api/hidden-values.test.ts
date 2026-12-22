import { parseEnv } from "node:util";
import { describe, expect, it } from "vite-plus/test";

import type { MemberPermissions } from "@clowder/db/api-key-scopes";
import {
    assertNothingHidden,
    assertPublishable,
    assertValuesStayHidden,
    hideEnvValues,
    hideResourceValues,
    hideSpecChanges,
    hideSpecValues,
    holdsValues,
    restoreHiddenEnv,
    restoreHiddenSpec,
    restoreHiddenValues,
    shownDraft,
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
            'A="(hidden, changed)"\nB=(hidden)\nNEW=(hidden)\n',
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
        "x: &f { app: { content: hunter2 } }\nservices: {}\nconfigs: { <<: *f }",
        "configs: { c: { content: '{{ hunter2.KEY }}' } }",
        "x: &v\n  # old: hunter2\n  value: new\nkind: Pod\nspec: { containers: [{ env: [{ name: A, <<: *v }] }] }",
        "kind: Pod\nspec:\n  containers:\n    - env:\n        - name: A\n          # value: hunter2\n",
        "kind: Service\n# hunter2\n---\nkind: Secret\nstringData: { a: x }\n",
        "# hunter2\nkind: Secret\nstringData:\n  a: x\n  # b: hunter2\n",
        "services:\n  a:\n    environment:\n      A: x\n\n# hunter2\n",
        "x: &k Secret\nkind: *k\nstringData: { a: hunter2 }",
        "stringData: { a: hunter2 }\nspec: { containers: [{ env: [{ name: A, value: hunter2 }] }] }",
        "kind: Deployment\nservices: { a: { environment: { A: hunter2 } } }",
        "x: &v { value: hunter2 }\nkind: Pod\nspec: { containers: [{ env: [{ name: A, <<: *v }] }] }",
    ])("hides the value in %j", (spec) => {
        expect(hideSpecValues(spec)).not.toMatch(/hunter2|aHVudGVyMg|123456/u);
    });

    it("leaves merged configs that hold nothing inline", () => {
        const spec =
            "x-configs: &c\n    app: { file: ./app.conf }\nservices: {}\nconfigs: { <<: *c }\n";

        expect(hideSpecValues(spec)).toBe(spec);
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
            draftRevision: 1,
            envRevision: 2,
        };

        const hidden = hideResourceValues(reader(["read"]), [row]);

        expect(JSON.stringify(hidden)).not.toContain("hunter2");
        expect(hidden).toMatchObject([
            {
                id: "r",
                settings: {
                    engine: "postgresql",
                    // Tells a value changed since, though it looks the same.
                    env: "A=(hidden)\n# Hidden values, revision 2\n",
                },
            },
        ]);
        expect(hideResourceValues(reader(["read", "secrets"]), row)).toBe(row);
        expect(hideResourceValues(reader(["read", "secrets"], ["s"]), row)).not.toBe(row);
    });

    it("refuses saving a placeholder over the value it hides", () => {
        const text = hideEnvValues("A=hunter2");

        expect(() => assertNothingHidden(reader(["write"]), production, text)).toThrow("hidden");
        expect(() =>
            assertNothingHidden(
                reader(["write"]),
                production,
                hideEnvValues("A=hunter2", "A=hunter1"),
            ),
        ).toThrow("hidden");
        expect(() => assertNothingHidden(reader(["write"]), production, "A=1")).not.toThrow();
        expect(() => assertNothingHidden(reader(["secrets"]), production, text)).not.toThrow();
    });

    it("keeps the stored value of a Variable sent back as it was shown", () => {
        const reference = "{{ 1b4e28ba-2fa1-11d2-883f-0016d3cca427.USER }}";
        const stored = `A=hunter2\nURL='postgres://${reference}:hunter2@db'\n`;
        const writer = reader(["write"]);

        const restore = (variables: Record<string, string>) =>
            restoreHiddenValues(writer, production, variables, stored);

        expect(hideEnvValues(stored)).toContain(`(hidden)${reference}`);
        expect(restore({ A: "(hidden, changed)", URL: `(hidden)${reference}`, NEW: "1" })).toEqual({
            A: "hunter2",
            URL: `postgres://${reference}:hunter2@db`,
            NEW: "1",
        });
        // A new name for it, or something around it.
        expect(() => restore({ B: "(hidden)" })).toThrow("hidden");
        expect(() => restore({ A: "x(hidden)" })).toThrow("hidden");
    });

    it("gives a file its hidden comments back when it's saved", () => {
        const writer = reader(["write"]);

        const stored = [
            "# Why it runs",
            "# twice",
            "services:",
            "  a:",
            "    image: nginx # pinned",
            "    environment:",
            "      # was hunter2",
            "      TOKEN: ${TOKEN}",
            "",
        ].join("\n");

        const shown = shownDraft({ draftSpec: stored, draftRevision: 3 })!;

        expect(shown).not.toMatch(/hunter2|twice|pinned/u);
        expect(shown).toContain("revision 3");
        expect(restoreHiddenSpec(writer, production, shown.replace("nginx", "caddy"), stored)).toBe(
            stored.replace("nginx", "caddy"),
        );
        // A number nothing had, and values, which can't come back.
        expect(() =>
            restoreHiddenSpec(writer, production, "a: 1 # Hidden comment 9\n", stored),
        ).toThrow("hidden");
        expect(() => restoreHiddenSpec(writer, production, "a: (hidden)\n", stored)).toThrow(
            "hidden",
        );
    });

    it("only refuses committing a comment that is among the values", () => {
        const writer = reader(["write", "deploy"]);

        const publish = (draftSpec: string) => () =>
            assertPublishable(writer, { ...production, draftSpec, draftConfigFiles: null });

        const environment = "services: \n  a:\n    environment:\n      T: ${T}";

        expect(publish(`# Why\n${environment}\n`)).not.toThrow();
        expect(publish(`${environment} # was hunter2\n`)).toThrow("hidden");
        expect(publish(environment.replace("${T}", "hunter2"))).toThrow("hidden");
    });

    it("keeps a sent .env as written, but for the lines left hidden", () => {
        const stored = "# rotate monthly\nA='hunter2 $x'\nB=1\nC=3\n";
        const sent = `B='$HOME'\nNEW='$raw'\n${hideEnvValues("A=hunter2")}# Hidden values, revision 4\n`;

        expect(restoreHiddenEnv(sent, stored)).toBe(
            "B='$HOME'\nNEW='$raw'\n# rotate monthly\nA='hunter2 $x'\n",
        );
        // Comments that were sent along aren't added again.
        expect(restoreHiddenEnv(stored, stored)).toBe(stored);
        expect(() => restoreHiddenEnv("B=(hidden)x\n", stored)).toThrow("hidden");
        expect(() => restoreHiddenEnv("D=(hidden)\n", stored)).toThrow("hidden");
    });

    it("says whether logs and images may hold a value", () => {
        expect(holdsValues("services: { a: { image: nginx } }", "")).toBe(false);
        expect(holdsValues("services: { a: { image: nginx } }", "A=1")).toBe(true);
        expect(holdsValues("services: { a: { image: 'nginx:${T}' } }", "")).toBe(true);
        expect(holdsValues("services: { a: { environment: { A: 1 } } }", "")).toBe(true);
    });

    it("refuses copying values to where the caller could read them", () => {
        const limited = reader(["secrets"], ["s"]);

        expect(() => assertValuesStayHidden(limited, production, staging)).toThrow("hidden");
        expect(() => assertValuesStayHidden(limited, staging, production)).not.toThrow();
        expect(() => assertValuesStayHidden(reader(["write"]), production, staging)).not.toThrow();
    });
});
