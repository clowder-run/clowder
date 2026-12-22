import { parseEnv } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { MemberPermissions } from "@clowder/db/api-key-scopes";
import {
    assertNothingHidden,
    assertPublishable,
    assertSpecVisible,
    assertValuesStayHidden,
    hideContainerValues,
    hideEnvValues,
    hideResourceValues,
    hideSpecChanges,
    hideSpecValues,
    patchHiddenEnv,
    restoreComments,
    restoreHiddenValues,
    withVariables,
} from "../../packages/api/src/secrets";
import { accessFor } from "../../packages/api/src/scopes";
import { podContainers } from "../../packages/kubernetes/src/runtime";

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

beforeEach(() => vi.stubEnv("APP_SECRET", "hidden-values-test-secret-at-least-32-bytes"));

afterEach(() => vi.unstubAllEnvs());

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
        "x: &r { configs: { a: { content: hunter2 } } }\n<<: *r\nservices: {}",
        "x: &k Secret\nkind: *k\nstringData: { a: hunter2 }",
        "stringData: { a: hunter2 }\nspec: { containers: [{ env: [{ name: A, value: hunter2 }] }] }",
        "kind: Deployment\nservices: { a: { environment: { A: hunter2 } } }",
        "services:\n  a:\n    # environment:\n    #   A: hunter2\n    image: nginx\n",
        "x: &e { A: '${A}' }\nservices:\n  a:\n    environment: *e # was hunter2\n",
        "# hunter2\nservices: { a: { environment: { A: '${A}' } } }\n# hunter2\n",
        "services: { a: { environment: hunter2, build: { args: hunter2 } } }",
        "x: &e hunter2\nservices: { a: { environment: *e } }",
        "kind: Pod\nspec: { containers: [{ env: hunter2 }], initContainers: [{ env: { A: hunter2 } }] }",
        "kind: Pod\nspec: { containers: [{ env: [A=hunter2, [hunter2]] }] }",
        "kind: ConfigMap # hunter2\n",
        "# hunter2\n",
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
        const spec = "services:\n  api:   { image: 'nginx#1' }\n";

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

        // Odd settings don't keep the rest from being hidden.
        for (const odd of [
            { settings: { env: null } },
            { settings: { env: { A: "hunter2" } } },
            { settings: ["hunter2"] },
            { draftConfigFiles: ["hunter2"] },
            { draftConfigFiles: { a: 1 } },
        ])
            expect(
                JSON.stringify(hideResourceValues(reader(["read"]), { ...row, ...odd })),
            ).not.toContain("hunter2");
    });

    it("hides why a pod failed, which may quote a value", () => {
        const [failed] = podContainers(
            {
                metadata: { name: "web-1", uid: "web-1" },
                spec: { containers: [{ name: "main", image: "nginx" }] },
                status: {
                    phase: "Pending",
                    conditions: [],
                    initContainerStatuses: [
                        {
                            name: "init",
                            state: { terminated: { exitCode: 1, message: "bad URL hunter2" } },
                        },
                    ],
                    containerStatuses: [
                        { name: "main", state: { waiting: { reason: "PodInitializing" } } },
                    ],
                },
            },
            "web",
        );

        expect(failed?.container.State.Error).toContain("hunter2");

        const hidden = hideContainerValues(false, failed!);

        expect(JSON.stringify(hidden)).not.toContain("hunter2");
        expect(hidden).toMatchObject({
            service: "web",
            container: { State: { Status: "created", Health: { Status: "unhealthy" } } },
        });
        expect(hideContainerValues(true, failed!)).toBe(failed);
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

    it("changes only what was edited in a .env its editor can't see", () => {
        const stored =
            "# rotate\nA=first\nB=${A}\n\nA='hunter2 $x'\nC=3\n# D=old hunter2\nnot a variable\n";

        const shown = hideEnvValues(stored);

        expect(patchHiddenEnv(stored, shown)).toBe(stored);
        expect(patchHiddenEnv(stored, `${shown}NEW='$raw'\n`)).toBe(`${stored}NEW='$raw'\n`);
        expect(patchHiddenEnv(stored, shown.replace("C=(hidden)\n", ""))).toBe(
            stored.replace("C=3\n", ""),
        );
        expect(patchHiddenEnv(stored, shown.replace("C=(hidden)", "C=4"))).toBe(
            stored.replace("C=3", "C=4"),
        );
        expect(() => patchHiddenEnv(stored, "C=(hidden)x\n")).toThrow("hidden");
        expect(() => patchHiddenEnv(stored, "D=(hidden)\n")).toThrow("hidden");
    });

    it.each([
        ["B=$HOST\n", "B='$HOST'\n", "B='$HOST'\n"],
        ["B='$HOST'\n", 'B="$HOST"\n', 'B="$HOST"\n'],
        ["TARGET=''\n", "TARGET=${SOURCE}\n", "TARGET=${SOURCE}\n"],
        ["TARGET='' # why\n", "TARGET=\n", "TARGET='' # why\n"],
        ["A='$x'\n", "A='(hidden)'\n", "A='$x'\n"],
        ["A=first\nB=${A}\n", "NEW=foo\nA=${NEW}\n", "NEW=foo\nA=${NEW}\n"],
        ["# a\nA=1\n# b\nB=${A}\n", "B=(hidden)\nA=(hidden)\n", "# b\nB=${A}\n# a\nA=1\n"],
        // The first A would win if it stayed above B.
        ["A=1\nB=2\nA=3\n", "A=(hidden)\nB=(hidden)\n", "A=3\nB=2\n"],
        // Swapping others leaves it, since B reads it.
        [
            "A=first\nB=${A}\nA=last\nC=1\nD=2\n",
            "B=(hidden)\nA=(hidden)\nD=(hidden)\nC=(hidden)\n",
            "A=first\nB=${A}\nA=last\nD=2\nC=1\n",
        ],
        ["A=1", "A=(hidden)", "A=1"],
        ["A=1", "A=(hidden)\nB=2", "A=1\nB=2\n"],
        ["", "B=2", "B=2\n"],
        ["# why\nA=1\n", "", "# why\n"],
        ["A='two\nlines'\nB=1\n", "A=(hidden)\n", "A='two\nlines'\n"],
    ])("saves %j edited as %j", (stored, sent, saved) => {
        expect(patchHiddenEnv(stored, sent)).toBe(saved);
    });

    it("refuses a quote that would swallow other variables", () => {
        expect(() => patchHiddenEnv("A='open\nB=1\n", "A=(hidden)\nB='2'\n")).toThrow("quote");
    });

    it("patches thousands of Variables at once", () => {
        const names = Array.from({ length: 4000 }, (_, index) => `KEY${index}`);
        const stored = names.map((name) => `${name}=x\n`).join("");
        const cleared = names.map((name) => `${name}=\n`).join("");
        const started = performance.now();

        expect(patchHiddenEnv(stored, cleared)).toBe(cleared);
        expect(patchHiddenEnv(stored, "")).toBe("");
        expect(withVariables(stored, Object.fromEntries(names.map((name) => [name, ""])))).toBe(
            cleared,
        );
        expect(withVariables(stored, {})).toBe("");
        expect(performance.now() - started).toBeLessThan(1000);
    });

    it("sets exactly the Variables given, in place", () => {
        expect(withVariables("# why\nA='$x'\nB=1\nC=2\n", { NEW: "a b", C: "3", A: "$y" })).toBe(
            "# why\nA='$y'\nC=3\nNEW=\"a b\"\n",
        );
        expect(withVariables("A='$x' # why\n", { A: "$x" })).toBe("A='$x' # why\n");
        expect(() => withVariables("A='$x'\n", { A: "it's $y" })).toThrow("single-quoted");

        // One no quoting could write again doesn't stop the others.
        const odd = "A='it\"s `odd\n";
        expect(withVariables(odd, { A: "'it\"s `odd", B: "1" })).toBe(`${odd}B=1\n`);
    });

    it("takes a file as a whole: hidden in part, it can't be replaced or committed", () => {
        const writer = reader(["write", "deploy"]);
        const environment = "services:\n  a:\n    environment:\n      T: ${T}";

        const check = (draftSpec: string) => () => {
            assertSpecVisible(writer, { ...production, draftSpec });
            assertPublishable(
                writer,
                { ...production, draftSpec, draftConfigFiles: null },
                `# in Git\n${environment}\n`,
            );
        };

        expect(check(`${environment}\n`)).not.toThrow();
        // Whoever reads the repository can see this one there.
        expect(check(`# in Git\n${environment}\n`)).not.toThrow();
        expect(() =>
            assertSpecVisible(writer, {
                ...production,
                draftSpec: `# was hunter2\n${environment}\n`,
            }),
        ).not.toThrow();
        // This one they'd see only once it's committed.
        expect(check(`# was hunter2\n${environment}\n`)).toThrow("commit");
        expect(check(`${environment} # was hunter2\n`)).toThrow("hidden");
        expect(check(environment.replace("${T}", "hunter2"))).toThrow("hidden");
    });

    it("keeps hidden comments when a file is edited", () => {
        const writer = reader(["write"]);

        const stored = [
            "# was hunter2",
            "services:",
            "  api:   { image: 'nginx#1' }   # old hunter2",
            "  run:",
            "    command: |",
            "      # not a comment",
            "      true",
            "    #  indented hunter2",
            "    image: busybox",
            "",
        ].join("\n");

        const shown = hideSpecValues(stored);

        const restore = (sent: string) => restoreComments(writer, production, sent, stored);

        expect(shown).not.toContain("hunter2");
        expect(shown).toContain("# not a comment");
        expect(restore(shown)).toBe(stored);
        expect(restore(`${shown}# Hidden values, revision 3\n`)).toBe(stored);
        expect(restore("web: # Hidden values, revision 7\n  image: nginx\n")).toBe(
            "web: \n  image: nginx\n",
        );
        // Not a comment inside a quoted text.
        const quoted = '{ a: "x\n# Hidden values, revision 3\ny" }\n';
        expect(restore(quoted)).toBe(quoted);
        expect(restore(shown.replace("busybox", "alpine # mine"))).toBe(
            stored.replace("busybox", "alpine # mine"),
        );
        expect(restore(shown.split("\n").slice(1).join("\n"))).toBe(
            stored.replace("# was hunter2\n", ""),
        );
        expect(() => restore("# Hidden comment 0123456789ab\n")).toThrow("Reload");
        // Only as a comment: anywhere else they'd read it.
        expect(restore(`a: "${shown.split("\n")[0]}"\n`)).not.toContain("hunter2");
        expect(restoreComments(reader(["secrets"]), production, shown, stored)).toBe(shown);
    });

    it("refuses copying values to where the caller could read them", () => {
        const limited = reader(["secrets"], ["s"]);

        expect(() => assertValuesStayHidden(limited, production, staging)).toThrow("hidden");
        expect(() => assertValuesStayHidden(limited, staging, production)).not.toThrow();
        expect(() => assertValuesStayHidden(reader(["write"]), production, staging)).not.toThrow();
    });
});
