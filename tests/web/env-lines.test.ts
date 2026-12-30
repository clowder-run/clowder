import { parseEnv } from "node:util";

import { describe, expect, it } from "vite-plus/test";

import {
    composeEnvironment,
    needsVariable,
} from "../../apps/web/src/lib/components/canvas/panel/compose-environment";
import {
    missingEnvLines,
    formatEnvValue,
    parseEnv as parseVariables,
    parseEnvLines,
    parsePastedVariables,
    removeEnvVariable,
    setEnvVariable,
} from "../../packages/config/src/env-lines";

const sample = [
    "# Database",
    "export DB_HOST=db # primary",
    'DB_PASS="s3cret #1"',
    "",
    'MULTI="line one',
    'line two"',
    "REF={{ 5d351c11-af82-4d21-bd1d-23306348db08.TOKEN }}",
    "DB_HOST=override",
    "",
].join("\n");

describe("parseEnvLines", () => {
    it("reads values the way Node's parseEnv does", () => {
        const rows = Object.fromEntries(parseEnvLines(sample).map((row) => [row.key, row.value]));

        expect(rows).toEqual(parseEnv(sample));
    });

    it.each(["K=abc#comment", 'K="unclosed', "K='a\nb'\nB=1", "K=a\u2028b", "K \t=a"])(
        "matches parseEnv for %j",
        (text) => {
            const rows = Object.fromEntries(parseEnvLines(text).map((row) => [row.key, row.value]));

            expect(rows).toEqual(parseEnv(text));
        },
    );

    it("keeps an empty value empty, where Node's parseEnv takes the next line or renames the key", () => {
        expect(parseVariables("PASSWORD= \nDATABASE=shop\n")).toEqual({
            PASSWORD: "",
            DATABASE: "shop",
        });
        expect(parseVariables("export PASSWORD=\nDATABASE=shop\n")).toEqual({
            PASSWORD: "",
            DATABASE: "shop",
        });
    });
});

describe("long input", () => {
    // Each took seconds when reading it was quadratic.
    it.each([
        ["spaces inside a key", `A${" ".repeat(250_000)}b`],
        ["spaces before a line separator", `A=${" ".repeat(250_000)}x\u2028y`],
        ["lines after an unclosed quote", `A="${"\nx".repeat(125_000)}`],
    ])("reads %s quickly", (_, text) => {
        const start = performance.now();

        parseEnvLines(text);
        expect(performance.now() - start).toBeLessThan(1_000);
    });
});

describe("setEnvVariable", () => {
    it("changes only the edited assignment", () => {
        const next = setEnvVariable(sample, "DB_PASS", "new value");

        expect(next).toBe(sample.replace('DB_PASS="s3cret #1"', 'DB_PASS="new value"'));
    });

    it("keeps single quotes so `$` stays literal", () => {
        expect(setEnvVariable("PASS='a$n'\n", "PASS", "b$n")).toBe("PASS='b$n'\n");
        expect(setEnvVariable("PASS='a$n'\n", "PASS", "it's")).toBe('PASS="it\'s"\n');
        // Any other quoting would expand `$n`, so the edit is refused instead.
        expect(() => setEnvVariable("PASS='a$n'\n", "PASS", "it's$n")).toThrow("single-quoted");
        expect(setEnvVariable("PASS='a$n'\r\nB=1\r\n", "PASS", "b$n")).toBe("PASS='b$n'\nB=1\r\n");
    });

    it("appends a new variable with a trailing newline", () => {
        expect(setEnvVariable("A=1", "B", "2")).toBe("A=1\nB=2\n");
    });

    it("replaces a multiline value and keeps the lines around it", () => {
        const next = setEnvVariable(sample, "MULTI", "single");

        expect(next.split("\n")).toContain("MULTI=single");
        expect(next).toContain("# Database");
        expect(parseEnv(next).REF).toBe(parseEnv(sample).REF);
    });

    it("renames without leaving duplicates behind", () => {
        const next = setEnvVariable(sample, "HOST", "x", "DB_HOST");

        expect(parseEnv(next).DB_HOST).toBeUndefined();
        expect(parseEnv(next).HOST).toBe("x");
    });
});

describe("removeEnvVariable", () => {
    it("drops every assignment of the key and nothing else", () => {
        const next = removeEnvVariable(sample, "DB_HOST");

        expect(parseEnv(next).DB_HOST).toBeUndefined();
        expect(next).toContain("# Database");
        expect(parseEnv(next).DB_PASS).toBe("s3cret #1");
    });
});

describe("formatEnvValue", () => {
    it.each(["plain", "with space", 'say "hi"', "a#b", "two\nlines", 'it\'s "both"'])(
        "round-trips %j",
        (value) => {
            expect(parseEnv(`K=${formatEnvValue(value)}`).K).toBe(value);
        },
    );

    // Quotes past the first character don't open a quoted value, so these stay bare.
    it.each(["a\"b'c`d", "a\\nb'c`d", "a\" b'c`d"])(
        "keeps %j bare, as parseEnv reads it",
        (value) => {
            expect(formatEnvValue(value)).toBe(value);
            expect(parseEnv(`K=${formatEnvValue(value)}`).K).toBe(value);
        },
    );

    it.each(["\"b'c`d", "a\"b'c`d "])("rejects %j, which no quoting keeps", (value) => {
        expect(() => formatEnvValue(value)).toThrow();
    });
});

describe("composeEnvironment", () => {
    it("reads list and map environments per service, skipping pass-through keys", () => {
        const compose = [
            "services:",
            "  db:",
            "    environment:",
            "      - TZ=Europe/Bucharest",
            "      - URL=a=b",
            "      - PASSTHROUGH",
            "  app:",
            "    environment:",
            "      PORT: 3000",
            "      EMPTY:",
            "  bare:",
            "    image: nginx",
        ].join("\n");

        expect(composeEnvironment(compose)).toEqual([
            { service: "db", key: "TZ", value: "Europe/Bucharest" },
            { service: "db", key: "URL", value: "a=b" },
            { service: "app", key: "PORT", value: "3000" },
        ]);
    });

    it("returns nothing for an unparsable draft", () => {
        expect(composeEnvironment("services: [")).toEqual([]);
    });
});

describe("parsePastedVariables", () => {
    const read = (text: string) => parsePastedVariables(text).map(({ key, value }) => [key, value]);

    it("reads .env and YAML-style lines alike", () => {
        expect(
            read('RAILPACK_SPA_OUTPUT_DIR: dist\nexport URL=postgres://a:b@db\nNAME: "x y"\n'),
        ).toEqual([
            ["RAILPACK_SPA_OUTPUT_DIR", "dist"],
            ["URL", "postgres://a:b@db"],
            ["NAME", "x y"],
        ]);
    });

    it("finds nothing in a bare name", () => {
        expect(read("JUST_A_NAME")).toEqual([]);
        expect(read("https://example.com")).toEqual([]);
        expect(read("localhost:5432")).toEqual([]);
    });

    it("reads a pasted Compose environment, map or list, without its section keys", () => {
        expect(read('environment:\n  FOO: bar\n  BAZ: ""\n')).toEqual([
            ["FOO", "bar"],
            ["BAZ", ""],
        ]);
        expect(read("environment:\n  - FOO=bar\n  - URL=http://x\n")).toEqual([
            ["FOO", "bar"],
            ["URL", "http://x"],
        ]);
    });

    it("keeps invalid names for the caller to refuse, and quoted lines as pasted", () => {
        expect(read("environment:\n  FIRST: one\n  EMPTY:\n")).toEqual([
            ["FIRST", "one"],
            ["EMPTY", ""],
        ]);
        expect(read("GOOD: one\n1BAD: three\n")).toEqual([
            ["GOOD", "one"],
            ["1BAD", "three"],
        ]);
        expect(read('TEXT="first\nHOST: value\nlast"\nNEXT: 1\n')).toEqual([
            ["TEXT", "first\nHOST: value\nlast"],
            ["NEXT", "1"],
        ]);
    });
});

describe("setEnvVariable with literal", () => {
    it("single-quotes a pasted literal value so its $ isn't expanded at deploy", () => {
        const [hash] = parsePastedVariables("HASH='$2b$12$abc'");

        expect(hash?.quote).toBe("'");
        expect(setEnvVariable("", "HASH", hash!.value, "HASH", true)).toBe("HASH='$2b$12$abc'\n");
    });
});

describe("parsePastedVariables quotes", () => {
    it("keeps a .env single quote, but not YAML's, which Compose still interpolates", () => {
        const [env, yaml] = parsePastedVariables("HASH='$2b$x'\nURL: '${HOST}/x'\n");

        expect(env).toMatchObject({ key: "HASH", value: "$2b$x", quote: "'" });
        expect(yaml).toMatchObject({ key: "URL", value: "${HOST}/x", quote: undefined });
    });
});

describe("needsVariable", () => {
    it.each([
        ["${KEY}", true],
        ["$KEY", true],
        ["http://${KEY}/x", true],
        ["${KEY:?required}", true],
        ["${KEY?required}", true],
        ["${KEY:-default}", false],
        ["${KEY_2}", false],
        ["$KEYS", false],
        ["$${KEY}", false],
        ["$$${KEY}", true],
        ["plain", false],
    ])("reads %s as %s", (value, needed) => {
        expect(needsVariable(value, "KEY")).toBe(needed);
    });
});

describe("missingEnvLines", () => {
    const example = `# My app
# docs: https://example.com

# The database
DATABASE_URL=postgres://localhost/app
export PORT=3000
# [web]
# Sent in emails
MAIL_FROM="Acme
Inc"

EMPTY=
`;

    it("takes the missing variables with their own comments", () => {
        expect(missingEnvLines(example, new Set(["PORT", "EMPTY"]))).toBe(
            `# The database
DATABASE_URL=postgres://localhost/app
# Sent in emails
MAIL_FROM="Acme
Inc"`,
        );
    });

    it("is empty when nothing is missing", () => {
        const known = new Set(["PORT", "EMPTY", "DATABASE_URL", "MAIL_FROM"]);

        expect(missingEnvLines(example, known)).toBe("");
        expect(missingEnvLines("# only comments\r\n", new Set())).toBe("");
        expect(missingEnvLines("A=1\r\nB=2\r\n", new Set(["A"]))).toBe("B=2");
    });
});
