/**
 * This oracle owns the promise that Clowder's `.env` helpers agree with Node's `parseEnv`. The
 * dashboard and every deploy read Variables with them. It owns `parseEnvLines`, `formatEnvValue`,
 * `setEnvVariable` and `removeEnvVariable` in `packages/config/src/env-lines.ts`.
 *
 * ```ts
 * parseEnvLines(text) // → the same key → value pairs as parseEnv(text)
 * parseEnv(`K=${formatEnvValue(value)}`).K // → value, or formatEnvValue throws when no quoting can store it
 * parseEnv(setEnvVariable(text, "A", "x")) // → parseEnv(text) with A = "x", or a throw
 * setEnvVariable(text, "A", "x") // → every line but A's assignments kept, A's last one replaced in place
 * parseEnv(removeEnvVariable(text, "A")) // → parseEnv(text) without A
 * ```
 *
 * A carriage return is where this goes wrong. Node drops every `\r` before it parses, so
 * `A="x\ry"` deploys as `xy`; a line-based reader that treats `\r` as part of a line sees no
 * assignment there at all, and a writer that quotes `\r` hands Node a value it will shorten.
 *
 * Three parts decide every answer. The quote: a value that opens `"`, `'` or `` ` `` runs to the
 * next matching quote, across lines, and an unclosed one is plain text unless a later line
 * closes it. The last assignment: a key assigned twice keeps its last value. The edit line: an
 * edit replaces the key's last assignment where it stands and drops its earlier ones.
 *
 * The laws. Parse agreement: for every `.env` text, `parseEnvLines` reads exactly the key → value
 * pairs `parseEnv` reads ("The variables Node's `parseEnv` would read", env-lines.ts:48). Format
 * round trip: for every string, `formatEnvValue` returns text that `parseEnv` reads back as that
 * string, and throws only when no quoting Node understands can store it (env-lines.ts:60). Edit
 * meaning: for every text and every set, rename or remove, `parseEnv` of the result is the old
 * variables with that one change; the edit may throw only when the value cannot be stored, when
 * the key is single-quoted and the value holds both `'` and `$` (env-lines.ts:96), or when the
 * text holds an unclosed quote that a written quote could close. Edit in place: for every text
 * with no unclosed quote, the result keeps every other line byte for byte and in order, puts the
 * new assignment where the key's last one was (or appends it), and keeps single quotes on a
 * single-quoted key (env-lines.ts:1-3, :86, :93).
 *
 * The model is Node's own `parseEnv`, which production cannot import (the canvas bundles this
 * module for the browser), plus the four quotings Node reads: bare, `"…"` with `\n` escapes,
 * `'…'` and `` `…` ``. Histories are short `.env` files built from comment, blank and assignment
 * lines with every quote style, multi-line values, unclosed quotes, inline comments, `export`,
 * spacing around `=`, CRLF endings and `\r` inside values, plus one edit. The driver observes the
 * returned text or the thrown message; the check parses that text with `parseEnv`.
 *
 * Limits. An empty value followed by whitespace (`A= ` then a newline) makes Node read the next
 * line as its value, and `export A=` with an empty value makes Node read the key `export A`.
 * Clowder reads an empty `A` in both, on purpose; the histories never write either layout, and
 * tests/web/env-lines.test.ts checks them. Not checked either is the empty key Node reads from a line of only `=` signs. The order of `parseEnvLines`' result is not checked. Keys are drawn from four names, and bare values hold no spaces.
 */
import { parseEnv } from "node:util";

import fc from "fast-check";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";

import {
    formatEnvValue,
    parseEnvLines,
    removeEnvVariable,
    setEnvVariable,
} from "../../packages/config/src/env-lines";

// --- Histories -------------------------------------------------------------------------------

type Quote = "" | '"' | "'" | "`";

type Assignment = {
    kind: "assign";
    key: string;
    exported: boolean;
    spaced: boolean;
    quote: Quote;
    body: string;
    closed: boolean;
    comment: boolean;
};

type Line = { kind: "comment"; body: string } | { kind: "blank" } | Assignment;

type EnvFile = { lines: Line[]; crlf: boolean; trailingNewline: boolean };

type Edit =
    | { kind: "set"; key: string; previousKey: string; value: string }
    | { kind: "remove"; key: string };

type EditHistory = { file: EnvFile; edit: Edit };

const KEYS = ["A", "B", "a.b", "C-D"];

const keyArb = fc.constantFrom(...KEYS);

const text = (units: string[], maxLength: number) =>
    fc.string({ unit: fc.constantFrom(...units), maxLength });

// Bare values hold no whitespace, so an empty value is never followed by spaces (a limit).
const bareArb = fc.record({
    kind: fc.constant("assign"),
    key: keyArb,
    exported: fc.boolean(),
    spaced: fc.boolean(),
    quote: fc.constant(""),
    body: text(["a", "b", "1", "2", "$", "=", "\\", "n", "-", "#"], 5),
    closed: fc.constant(true),
    comment: fc.boolean(),
});

const QUOTED_UNITS = ["a", "1", " ", "$", "#", "\\", "n", "=", '"', "'", "`", "\r"];

const quotedArb = (quote: '"' | "'" | "`") => {
    const units = QUOTED_UNITS.filter((unit) => unit !== quote);

    return fc.oneof(
        fc.record({
            kind: fc.constant("assign"),
            key: keyArb,
            exported: fc.boolean(),
            spaced: fc.boolean(),
            quote: fc.constant(quote),
            // A line inside the body may be read as one of its own, so it keeps the same limit.
            body: text([...units, "\n"], 6).filter(
                (body) => !/=[ \t\r]*[ \t][ \t\r]*\n/u.test(body),
            ),
            closed: fc.constant(true),
            comment: fc.boolean(),
        }),
        fc.record({
            kind: fc.constant("assign"),
            key: keyArb,
            exported: fc.boolean(),
            spaced: fc.boolean(),
            quote: fc.constant(quote),
            body: text(units, 4),
            closed: fc.constant(false),
            comment: fc.boolean(),
        }),
    );
};

const closedQuotedArb = (quote: '"' | "'" | "`") =>
    fc.record({
        kind: fc.constant("assign"),
        key: keyArb,
        exported: fc.boolean(),
        spaced: fc.boolean(),
        quote: fc.constant(quote),
        body: text([...QUOTED_UNITS.filter((unit) => unit !== quote), "\n"], 6),
        closed: fc.constant(true),
        comment: fc.boolean(),
    });

const otherLineArb = fc.oneof(
    fc.record({ kind: fc.constant("comment"), body: text(["a", " ", '"', "'", "`", "="], 4) }),
    fc.record({ kind: fc.constant("blank") }),
);

const fileArb = (unclosed: boolean): fc.Arbitrary<EnvFile> =>
    fc.record({
        lines: fc.array(
            fc.oneof(
                { arbitrary: bareArb, weight: 3 },
                { arbitrary: unclosed ? quotedArb('"') : closedQuotedArb('"'), weight: 2 },
                { arbitrary: unclosed ? quotedArb("'") : closedQuotedArb("'"), weight: 2 },
                { arbitrary: unclosed ? quotedArb("`") : closedQuotedArb("`"), weight: 1 },
                { arbitrary: otherLineArb, weight: 1 },
            ),
            { maxLength: 6 },
        ),
        crlf: fc.boolean(),
        trailingNewline: fc.boolean(),
    });

const valueArb = fc.oneof(
    {
        arbitrary: text(
            ["a", "1", "2", " ", "$", "#", "=", "\\", "n", '"', "'", "`", "\n", "\r"],
            6,
        ),
        weight: 4,
    },
    { arbitrary: fc.string({ unit: "binary", maxLength: 4 }), weight: 1 },
);

const editArb: fc.Arbitrary<Edit> = fc.oneof(
    fc.record({ kind: fc.constant("set"), key: keyArb, previousKey: keyArb, value: valueArb }),
    fc.record({ kind: fc.constant("remove"), key: keyArb }),
);

const editHistoryArb = (unclosed: boolean): fc.Arbitrary<EditHistory> =>
    fc.record({ file: fileArb(unclosed), edit: editArb });

// --- Rendering and the model --------------------------------------------------------------------

const eolOf = (file: EnvFile) => (file.crlf ? "\r\n" : "\n");

function renderLine(line: Line, eol: string) {
    if (line.kind === "blank") return "";

    if (line.kind === "comment") return `# ${line.body}`;

    const value =
        line.quote === ""
            ? line.body
            : `${line.quote}${line.body.replaceAll("\n", eol)}${line.closed ? line.quote : ""}`;

    // `export A=` with an empty value is Node's `export A` key, a limit this grammar leaves out.
    const prefix = line.exported && value !== "" ? "export " : "";

    const assignment = line.spaced
        ? `  ${prefix}${line.key} =${value === "" ? "" : ` ${value}`}`
        : `${prefix}${line.key}=${value}`;

    return line.comment ? `${assignment} # note` : assignment;
}

function render(file: EnvFile) {
    const eol = eolOf(file);

    // An empty file has no last line to end, so a trailing newline would add a blank one.
    const end = file.trailingNewline && file.lines.length > 0 ? eol : "";

    return file.lines.map((line) => renderLine(line, eol)).join(eol) + end;
}

/** Node's reading of a text, as sorted pairs so key order never matters. */
function nodeVariables(envText: string) {
    return sortPairs(
        // A line of only `=` signs makes parseEnv read an empty key, which no one can use (a limit).
        Object.entries(parseEnv(envText)).flatMap(([key, value]) =>
            key === "" ? [] : [[key, value ?? ""]],
        ),
    );
}

function sortPairs(pairs: string[][]) {
    return pairs.toSorted(([left = ""], [right = ""]) =>
        left < right ? -1 : left > right ? 1 : 0,
    );
}

/**
 * The quotings Node reads: bare, double with `\n` escapes, single, backtick. A bare value that
 * starts with a quote is an unclosed quote, which any later line holding that quote would close.
 */
function storable(value: string) {
    const bare = /^["'`]/u.test(value) ? [] : [value];

    return [...bare, `"${value.replaceAll("\n", "\\n")}"`, `'${value}'`, `\`${value}\``].some(
        (written) => parseEnv(`K=${written}`).K === value,
    );
}

const hasUnclosedQuote = (file: EnvFile) =>
    file.lines.some((line) => line.kind === "assign" && line.quote !== "" && !line.closed);

/** The last assignment of `key` in the plan, by line index. */
function lastAssignment(file: EnvFile, key: string) {
    return file.lines.findLastIndex((line) => line.kind === "assign" && line.key === key);
}

/** The edit may throw: the value can't be stored, a single-quoted key meets `'` and `$`, or an unclosed quote. */
function editMayThrow(history: EditHistory) {
    if (hasUnclosedQuote(history.file)) return true;

    if (history.edit.kind === "remove") return false;

    const { previousKey, value } = history.edit;

    const last = history.file.lines[lastAssignment(history.file, previousKey)];

    const literal = last?.kind === "assign" && last.quote === "'";

    return !storable(value) || (literal && value.includes("'") && value.includes("$"));
}

function expectedVariables(history: EditHistory) {
    const edit = history.edit;

    const kept = nodeVariables(render(history.file)).filter(([key]) =>
        edit.kind === "remove" ? key !== edit.key : key !== edit.previousKey && key !== edit.key,
    );

    return edit.kind === "set" ? sortPairs([...kept, [edit.key, edit.value]]) : kept;
}

/** The raw `\n`-split lines each plan line occupies in the rendered text. */
function lineRanges(file: EnvFile) {
    let start = 0;

    return file.lines.map((line) => {
        const span = line.kind === "assign" ? line.body.split("\n").length : 1;

        const range = { start, end: start + span };

        start += span;

        return range;
    });
}

type InPlace =
    | { kind: "exact"; text: string }
    | {
          kind: "around";
          before: string[];
          after: string[];
          key: string;
          value: string;
          /** single: must stay single-quoted; throw: a single-quoted key meets ' and $; free: any quoting. */
          quoting: "single" | "throw" | "free";
      };

function expectedInPlace(history: EditHistory): InPlace {
    const raw = render(history.file).split("\n");

    const ranges = lineRanges(history.file);

    const edit = history.edit;

    const removed = (line: Line) =>
        line.kind === "assign" &&
        (edit.kind === "remove"
            ? line.key === edit.key
            : line.key === edit.previousKey || line.key === edit.key);

    const last = edit.kind === "set" ? lastAssignment(history.file, edit.previousKey) : -1;

    const linesOf = (from: number, to: number) =>
        history.file.lines.slice(from, to).flatMap((line, offset) => {
            const range = ranges[from + offset];

            return removed(line) || !range ? [] : raw.slice(range.start, range.end);
        });

    const tail = history.file.trailingNewline ? [""] : [];

    if (edit.kind === "remove")
        return {
            kind: "exact",
            text: [...linesOf(0, history.file.lines.length), ...tail].join("\n"),
        };

    if (last === -1) {
        const kept = [...linesOf(0, history.file.lines.length), ...tail];

        // Appending keeps the text as it was and ends the file with the new line.
        return {
            kind: "around",
            before: kept.at(-1) === "" ? kept.slice(0, -1) : kept,
            after: [""],
            key: edit.key,
            value: edit.value,
            quoting: "free",
        };
    }

    const line = history.file.lines[last];

    const single = line?.kind === "assign" && line.quote === "'";

    return {
        kind: "around",
        before: linesOf(0, last),
        after: [...linesOf(last + 1, history.file.lines.length), ...tail],
        key: edit.key,
        value: edit.value,
        quoting: !single
            ? "free"
            : !edit.value.includes("'")
              ? "single"
              : edit.value.includes("$")
                ? "throw"
                : "free",
    };
}

// --- Driver and checks ------------------------------------------------------------------------

type Outcome = { text: string } | { threw: string } | { nothing: true };

function runEdit(history: EditHistory): Outcome {
    const envText = render(history.file);

    try {
        const edit = history.edit;

        const text: string | undefined =
            edit.kind === "remove"
                ? removeEnvVariable(envText, edit.key)
                : setEnvVariable(envText, edit.key, edit.value, edit.previousKey);

        // A changed copy of production can return nothing; record it so a law rejects it.
        return text === undefined ? { nothing: true } : { text };
    } catch (error) {
        return { threw: String(error) };
    }
}

// SAFETY: the edit drivers record only `Outcome` values at the `result` checkpoint.
const outcomeOf = (observations: ReadonlyArray<Observation>) =>
    observations.find((observation) => observation.checkpoint === "result")?.value as
        | Outcome
        | undefined;

function throwVerdict(
    law: string,
    outcome: Outcome | undefined,
    mayThrow: boolean,
): Verdict | undefined {
    if (!outcome || "nothing" in outcome)
        return violation("result", "the edit returned no text", law);

    if (!("threw" in outcome)) return undefined;

    return mayThrow
        ? pass
        : violation("result", `the edit threw on a value it can store: ${outcome.threw}`, law);
}

const editReached = (history: EditHistory) => {
    const states: string[] = [];
    const lines = history.file.lines;
    const assigned = lines.flatMap((line) => (line.kind === "assign" ? [line.key] : []));

    if (lines.some((line) => line.kind === "assign" && line.body.includes("\n")))
        states.push("multi-line value");

    if (new Set(assigned).size < assigned.length) states.push("duplicate key");

    if (hasUnclosedQuote(history.file)) states.push("unclosed quote");

    if (
        render(history.file).includes("\r") ||
        (history.edit.kind === "set" && history.edit.value.includes("\r"))
    )
        states.push("carriage return");

    if (history.edit.kind === "set" && history.edit.key !== history.edit.previousKey)
        states.push("rename");

    if (
        history.edit.kind === "set" &&
        lastAssignment(history.file, history.edit.previousKey) === -1
    )
        states.push("appended");

    if (history.edit.kind === "set") {
        const last = lines[lastAssignment(history.file, history.edit.previousKey)];

        if (last?.kind === "assign" && last.quote === "'") states.push("single-quoted");
    }

    return states;
};

const assign = (key: string, quote: Quote, body: string, closed = true): Assignment => ({
    kind: "assign",
    key,
    exported: false,
    spaced: false,
    quote,
    body,
    closed,
    comment: false,
});

// --- Laws -------------------------------------------------------------------------------------

oracleProperty({
    id: "env-lines/parse-agreement",
    law: {
        statement:
            "For every .env text, parseEnvLines(text) holds exactly the key → value pairs that Node's parseEnv(text) holds.",
        authority:
            'packages/config/src/env-lines.ts:48: "The variables Node\'s `parseEnv` would read, last assignment winning"; :3: "Parsing follows Node\'s `parseEnv`, which the server deploys with".',
        limits: "No empty value followed by whitespace, no `export` on an empty value (Node reads them oddly). Order of the result not checked.",
    },
    owns: [
        "packages/config/src/env-lines.ts#parseEnvLines",
        "packages/config/src/env-lines.ts#formatEnvValue",
        "packages/config/src/env-lines.ts#setEnvVariable",
        "packages/config/src/env-lines.ts#removeEnvVariable",
    ],
    histories: {
        arbitrary: fileArb(true),
        runs: 300,
        fixedSeeds: [1],
        states: ["carriage return", "multi-line value", "unclosed quote"],
        measured: ["duplicate key"],
        constructed: [
            {
                name: "carriage return in a quoted value",
                enters: ["carriage return"],
                build: (file): EnvFile => ({
                    ...file,
                    lines: [assign("A", '"', "a\rn"), ...file.lines.slice(0, 5)],
                }),
            },
            {
                name: "multi-line value",
                enters: ["multi-line value"],
                build: (file): EnvFile => ({
                    ...file,
                    lines: [assign("A", "'", "a\nn=1"), ...file.lines.slice(0, 5)],
                }),
            },
            {
                name: "unclosed quote",
                enters: ["unclosed quote"],
                build: (file): EnvFile => ({
                    ...file,
                    lines: [assign("A", '"', "nan", false), ...file.lines.slice(0, 5)],
                }),
            },
        ],
    },
    model: (file: EnvFile) => nodeVariables(render(file)),
    // Each assignment is read once: a reader that rescans lines does work the result never shows.
    work: { ratio: 1 },
    reached: (file: EnvFile) => editReached({ file, edit: { kind: "remove", key: "A" } }),
    driver: (file: EnvFile, observe) => {
        try {
            observe(
                "variables",
                sortPairs(parseEnvLines(render(file)).map((entry) => [entry.key, entry.value])),
            );
        } catch (error) {
            observe("variables", { threw: String(error) });
        }
    },
    check: (_file, observations, expected) =>
        differs("variables", "parse agreement", observations[0]?.value, expected) ?? pass,
    calibrations: [
        {
            name: "a dropped variable",
            law: "parse agreement",
            history: { constructed: "multi-line value" },
            corrupt: (trace) => trace.map((observation) => ({ ...observation, value: [] })),
        },
    ],
});

oracleProperty({
    id: "env-lines/format-round-trip",
    law: {
        statement:
            "For every string v, parseEnv(`K=${formatEnvValue(v)}`).K is v; formatEnvValue throws only when no quoting Node reads (bare, \"…\" with \\n escapes, '…', `…`) can store v.",
        authority:
            'packages/config/src/env-lines.ts:60: "Writes a value so `parseEnv` reads it back unchanged, or throws when no quoting can."',
        limits: "Values have no lone surrogates.",
    },
    owns: ["packages/config/src/env-lines.ts#formatEnvValue"],
    histories: {
        arbitrary: valueArb,
        runs: 500,
        fixedSeeds: [1],
        states: ["carriage return", "unstorable"],
        constructed: [
            {
                name: "carriage return",
                enters: ["carriage return"],
                build: () => "a\r",
            },
            { name: "every quote and a newline", enters: ["unstorable"], build: () => "\"'`\\n" },
            { name: "every quote, inside a bare value", enters: [], build: () => "a\" '`1" },
        ],
    },
    model: (value: string) => (storable(value) ? { readsBack: value } : { threw: true }),
    reached: (value: string) => [
        ...(value.includes("\r") ? ["carriage return"] : []),
        ...(storable(value) ? [] : ["unstorable"]),
    ],
    driver: (value: string, observe) => {
        try {
            observe("result", { readsBack: parseEnv(`K=${formatEnvValue(value)}`).K ?? null });
        } catch {
            observe("result", { threw: true });
        }
    },
    check: (_value, observations, expected) =>
        differs("result", "format round trip", observations[0]?.value, expected) ?? pass,
    calibrations: [
        {
            name: "a shortened value",
            law: "format round trip",
            history: { constructed: "carriage return" },
            corrupt: (trace) =>
                trace.map((observation) => ({ ...observation, value: { readsBack: "" } })),
        },
    ],
});

oracleProperty({
    id: "env-lines/edit-meaning",
    law: {
        statement:
            "For every .env text and every set, rename or remove, parseEnv of the result is parseEnv of the text with that one change; the edit throws only when the value can't be stored, a single-quoted key meets both ' and $, or the text holds an unclosed quote.",
        authority:
            "packages/config/src/env-lines.ts:1-4 (edits that leave every other line untouched; parseEnv is what deploys), :86 (sets key, replacing its last assignment), :93-:100 (single-quoted values keep $ literal).",
        limits: "No empty value followed by whitespace, no `export` on an empty value. Four key names.",
    },
    owns: [
        "packages/config/src/env-lines.ts#parseEnvLines",
        "packages/config/src/env-lines.ts#formatEnvValue",
        "packages/config/src/env-lines.ts#setEnvVariable",
        "packages/config/src/env-lines.ts#removeEnvVariable",
    ],
    histories: {
        arbitrary: editHistoryArb(true),
        runs: 300,
        fixedSeeds: [1],
        states: ["unclosed quote", "carriage return", "rename", "duplicate key", "appended"],
        measured: ["multi-line value", "single-quoted"],
        constructed: [
            {
                name: "quoted edit after an unclosed quote",
                enters: ["unclosed quote"],
                build: (history): EditHistory => ({
                    file: {
                        ...history.file,
                        lines: [
                            assign("A", '"', "nan", false),
                            assign("B", "", "a"),
                            assign("C-D", "", "12"),
                        ],
                    },
                    edit: { kind: "set", key: "C-D", previousKey: "C-D", value: "a b" },
                }),
            },
            {
                name: "unclosed quote swallowing as many lines as the edit writes",
                enters: ["unclosed quote"],
                build: (history): EditHistory => ({
                    file: {
                        ...history.file,
                        lines: [assign("A", '"', "n", false), assign("B", "'", "$a")],
                    },
                    edit: { kind: "set", key: "B", previousKey: "B", value: '"\nn=2' },
                }),
            },
            {
                name: "carriage return in the new value",
                enters: ["carriage return"],
                build: (history): EditHistory => ({
                    file: { ...history.file, crlf: false, lines: history.file.lines.slice(0, 5) },
                    edit: { kind: "set", key: "A", previousKey: "A", value: "a\r" },
                }),
            },
            {
                name: "rename onto a duplicate",
                enters: ["rename", "duplicate key"],
                build: (history): EditHistory => ({
                    file: {
                        ...history.file,
                        lines: [assign("A", "", "1"), assign("B", "'", "$a"), assign("B", "", "2")],
                    },
                    edit: { kind: "set", key: "A", previousKey: "B", value: "n2" },
                }),
            },
            {
                name: "append",
                enters: ["appended"],
                build: (history): EditHistory => ({
                    file: {
                        ...history.file,
                        lines: history.file.lines.filter((line) => line.kind !== "assign"),
                    },
                    edit: { kind: "set", key: "A", previousKey: "A", value: "a" },
                }),
            },
        ],
    },
    model: (history: EditHistory) => ({
        variables: expectedVariables(history),
        mayThrow: editMayThrow(history),
    }),
    reached: editReached,
    driver: (history: EditHistory, observe) => observe("result", runEdit(history)),
    check: (_history, observations, expected) => {
        const outcome = outcomeOf(observations);

        const thrown = throwVerdict("edit meaning", outcome, expected.mayThrow);

        if (thrown || !outcome || !("text" in outcome)) return thrown ?? pass;

        return (
            differs("result", "edit meaning", nodeVariables(outcome.text), expected.variables) ??
            pass
        );
    },
    calibrations: [
        {
            name: "an edit that loses a neighbour",
            law: "edit meaning",
            history: { constructed: "rename onto a duplicate" },
            corrupt: (trace) =>
                trace.map((observation) => ({ ...observation, value: { text: "" } })),
        },
    ],
});

oracleProperty({
    id: "env-lines/edit-in-place",
    law: {
        statement:
            "For every .env text with no unclosed quote and every set, rename or remove, the result keeps every line outside the key's assignments byte for byte and in order, and puts exactly one assignment of the key where its last one was (or appends it). A single-quoted key stays single-quoted, and throws when the new value holds both ' and $.",
        authority:
            'packages/config/src/env-lines.ts:1-3: "Row-level edits on a `.env` file that leave every other line untouched, so comments, blank lines, quoting and `export` prefixes survive"; :86: "replacing its last assignment in place, or appending it. Earlier duplicates are dropped."; :93: "Single quotes keep `$` literal at deploy, so an edit must not drop them."',
        limits: "Texts with an unclosed quote are left to edit meaning. The new line's own quoting is free except for the single-quote rule, and a single-quoted key's value holding ' but no $.",
    },
    owns: [
        "packages/config/src/env-lines.ts#parseEnvLines",
        "packages/config/src/env-lines.ts#formatEnvValue",
        "packages/config/src/env-lines.ts#setEnvVariable",
        "packages/config/src/env-lines.ts#removeEnvVariable",
    ],
    histories: {
        arbitrary: editHistoryArb(false),
        runs: 300,
        fixedSeeds: [1],
        states: ["rename", "duplicate key", "appended", "multi-line value", "single-quoted"],
        measured: ["carriage return"],
        constructed: [
            {
                name: "edit between multi-line values",
                enters: ["multi-line value", "duplicate key"],
                build: (history): EditHistory => ({
                    file: {
                        ...history.file,
                        lines: [
                            assign("A", '"', "a\nn=1"),
                            { kind: "comment", body: "a" },
                            assign("B", "'", "$a"),
                            assign("B", "`", "a\nn"),
                        ],
                    },
                    edit: { kind: "set", key: "B", previousKey: "B", value: "$n" },
                }),
            },
            {
                name: "single-quoted key meets ' and $",
                enters: ["single-quoted"],
                build: (history): EditHistory => ({
                    file: { ...history.file, lines: [assign("A", "'", "$a")] },
                    edit: { kind: "set", key: "A", previousKey: "A", value: "'$" },
                }),
            },
            {
                name: "rename",
                enters: ["rename"],
                build: (history): EditHistory => ({
                    file: {
                        ...history.file,
                        lines: [assign("A", "", "1"), { kind: "blank" }, assign("B", "", "2")],
                    },
                    edit: { kind: "set", key: "C-D", previousKey: "A", value: "3" },
                }),
            },
            {
                name: "append",
                enters: ["appended"],
                build: (history): EditHistory => ({
                    file: { ...history.file, lines: [{ kind: "comment", body: "a" }] },
                    edit: { kind: "set", key: "A", previousKey: "A", value: "a" },
                }),
            },
        ],
    },
    model: (history: EditHistory) => ({
        layout: expectedInPlace(history),
        mayThrow: editMayThrow(history),
    }),
    reached: editReached,
    driver: (history: EditHistory, observe) => observe("result", runEdit(history)),
    check: (_history, observations, expected) => {
        const outcome = outcomeOf(observations);

        const { layout } = expected;

        if (
            layout.kind === "around" &&
            layout.quoting === "throw" &&
            !(outcome && "threw" in outcome)
        )
            return violation(
                "result",
                "a single-quoted key took a value holding ' and $ without throwing",
                "edit in place",
            );

        const thrown = throwVerdict("edit in place", outcome, expected.mayThrow);

        if (thrown || !outcome || !("text" in outcome)) return thrown ?? pass;

        if (layout.kind === "exact")
            return differs("result", "edit in place", outcome.text, layout.text) ?? pass;

        const lines = outcome.text.split("\n");

        const middle = lines.slice(layout.before.length, lines.length - layout.after.length);

        const first = middle[0] ?? "";

        // Only `"…"` escapes a newline; every other quoting writes it, so the assignment spans its lines.
        const span = first.startsWith(`${layout.key}="`) ? 1 : layout.value.split("\n").length;

        return (
            differs(
                "result",
                "edit in place",
                lines.slice(0, layout.before.length),
                layout.before,
                "lines before the edit changed",
            ) ??
            differs(
                "result",
                "edit in place",
                lines.slice(lines.length - layout.after.length),
                layout.after,
                "lines after the edit changed",
            ) ??
            differs(
                "result",
                "edit in place",
                middle.length,
                span,
                "the edited region is not exactly the new assignment",
            ) ??
            differs(
                "result",
                "edit in place",
                first.startsWith(`${layout.key}=`),
                true,
                "the edited region does not start with the key",
            ) ??
            (layout.quoting === "single" && !first.startsWith(`${layout.key}='`)
                ? violation(
                      "result",
                      "the single quotes on the key were dropped",
                      "edit in place",
                      { actual: first, expected: `${layout.key}='…'` },
                  )
                : pass)
        );
    },
    calibrations: [
        {
            name: "a dropped comment",
            law: "edit in place",
            history: { constructed: "edit between multi-line values" },
            corrupt: (trace) =>
                trace.map((observation) => ({
                    ...observation,
                    value: { text: "A=\"a\nn=1\"\nB='$n'" },
                })),
        },
    ],
});

// Letters, digits and `_ . - / :` need no quoting in any .env reader.
const PLAIN_UNITS = ["a", "Z", "0", "9", "_", ".", "-", "/", ":"];

oracleProperty({
    id: "env-lines/plain-bare",
    law: {
        statement:
            "For every value made only of letters, digits, `_`, `.`, `-`, `/` and `:`, formatEnvValue(value) is the value itself, unquoted.",
        authority:
            'tests/web/env-lines.test.ts:58: setEnvVariable("A=1", "B", "2") is "A=1\\nB=2\\n".',
        limits: "Other values may be written bare or quoted; format round trip decides what they read back as.",
    },
    owns: ["packages/config/src/env-lines.ts#formatEnvValue"],
    histories: {
        arbitrary: text(PLAIN_UNITS, 8),
        runs: 100,
        fixedSeeds: [1],
        states: ["empty"],
        constructed: [{ name: "empty", enters: ["empty"], build: () => "" }],
    },
    model: (value: string) => value,
    reached: (value: string) => (value === "" ? ["empty"] : []),
    driver: (value: string, observe) => {
        try {
            observe("written", formatEnvValue(value));
        } catch (error) {
            observe("written", { threw: String(error) });
        }
    },
    check: (_value, observations, expected) =>
        differs("written", "plain bare", observations[0]?.value, expected) ?? pass,
    calibrations: [
        {
            name: "a quoted plain value",
            law: "plain bare",
            history: { constructed: "empty" },
            corrupt: (trace) => trace.map((observation) => ({ ...observation, value: '""' })),
        },
    ],
});
