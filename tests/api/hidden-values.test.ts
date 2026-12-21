import { describe, expect, it } from "vite-plus/test";

import type { MemberPermissions } from "@clowder/db/api-key-scopes";
import {
    assertNothingHidden,
    assertValuesStayHidden,
    hideEnvValues,
    hideResourceValues,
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
    it("keeps a .env's names, and drops comments that may hold values", () => {
        expect(hideEnvValues("# OLD=hunter2\nA=hunter2\nB='multi\nline hunter2'\n")).toBe(
            "A=(hidden)\nB=(hidden)\n",
        );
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
