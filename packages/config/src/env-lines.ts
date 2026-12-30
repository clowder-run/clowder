/**
 * Row-level edits on a `.env` file that leave every other line untouched, so comments, blank lines,
 * quoting and `export` prefixes survive editing one variable. Deploys read Variables with it too, so
 * they always get what the dashboard shows. Parsing follows Node's `parseEnv`, where the last
 * assignment of a key wins, except for an empty value: after `A= ` Node takes the next line as the
 * value, and it reads `export A=` as a key named `export A`.
 */

export type EnvVariable = {
    key: string;
    value: string;
    /** The quote around the value, if any; single quotes keep `$` literal at deploy. */
    quote?: string;
    /** First and last line of the assignment; quoted values may span lines. */
    start: number;
    end: number;
};

// Like parseEnv, a key is whatever precedes the first `=`, trimmed, after any leading `=`; a `#`
// line is a comment. The key is trimmed after matching, and `.` matches any character, since
// backtracking over a long line would block the server.
const assignment = /^[\s=]*(?:export\s+)?([^\s=#][^=]*)=\s*(.*)$/su;

const quotes = new Set(['"', "'", "`"]);

function unquote(raw: string, lines: string[], index: number) {
    const quote = raw[0];

    // Unquoted values end at the first `#`, even without a space before it.
    if (!quote || !quotes.has(quote))
        return { value: (raw.split("#")[0] ?? "").trim(), end: index };

    let line = raw.slice(1);

    let text = line;

    let end = index;

    // A quoted value continues onto later lines until its closing quote.
    while (!line.includes(quote) && end + 1 < lines.length) {
        end += 1;
        line = lines[end]!;
        text += `\n${line}`;
    }

    const close = text.indexOf(quote);

    // Without a closing quote anywhere, the quote starts a plain one-line value, kept whole like parseEnv.
    if (close === -1) return { value: raw, end: index };

    const value = text.slice(0, close);

    return { value: quote === '"' ? value.replaceAll("\\n", "\n") : value, quote, end };
}

/** The variables Node's `parseEnv` would read, last assignment winning, in file order. */
export function parseEnvLines(text: string) {
    const variables = new Map<string, EnvVariable>();

    for (const entry of parseAllAssignments(text)) variables.set(entry.key, entry);

    return [...variables.values()].toSorted((left, right) => left.start - right.start);
}

/** What the raw editor starts a Compose service's variables with; see `splitRawEnvironment`. */
const SECTION_HEADER = /^# \[[^\]]+\]$/u;

/**
 * The lines of `example`, a repository's `.env.example`, that set a variable missing from `known`,
 * each with the comments right above it. Empty when none is missing.
 */
export function missingEnvLines(example: string, known: ReadonlySet<string>) {
    const lines = example.replaceAll("\r", "").split("\n");

    return parseEnvLines(lines.join("\n"))
        .flatMap(({ key, start, end }) => {
            if (known.has(key)) return [];

            let first = start;

            while (first > 0 && lines[first - 1]!.trimStart().startsWith("#")) first -= 1;

            return lines.slice(first, end + 1).filter((line) => !SECTION_HEADER.test(line));
        })
        .join("\n");
}

/** A `.env` file's variables by name, in file order. */
export function parseEnv(text: string): Record<string, string> {
    return Object.fromEntries(parseEnvLines(text).map(({ key, value }) => [key, value]));
}

/** Writes a value so `parseEnv` reads it back unchanged, or throws when no quoting can. */
export function formatEnvValue(value: string) {
    // parseEnv drops every carriage return, so no quoting reads one back.
    if (value.includes("\r")) throw new Error("A .env value can't hold a carriage return.");

    if (/^[^\s#"'`\\]*$/u.test(value)) return value;

    if (!value.includes('"') && !value.includes("\\n")) return `"${value.replaceAll("\n", "\\n")}"`;

    if (!value.includes("'")) return `'${value}'`;

    if (!value.includes("`")) return `\`${value}\``;

    // Quotes past the first character don't open a quoted value, and inner spaces stay, so such a
    // value can stay bare.
    if (/^[^\s#"'`](?:[^\n#]*[^\s#])?$/u.test(value)) return value;

    throw new Error("This value mixes \", ' and ` quotes in a way a .env file can't store.");
}

function withoutLines(text: string, ranges: { start: number; end: number }[]) {
    const drop = new Set(
        ranges.flatMap(({ start, end }) =>
            Array.from({ length: end - start + 1 }, (_, i) => start + i),
        ),
    );

    return text
        .split("\n")
        .filter((_, index) => !drop.has(index))
        .join("\n");
}

/**
 * Sets `key`, replacing its last assignment in place, or appending it. Earlier duplicates are dropped.
 * `literal` single-quotes the value, like a pasted `KEY='...'`, so its `$` isn't expanded at deploy.
 */
export function setEnvVariable(
    text: string,
    key: string,
    value: string,
    previousKey = key,
    literal = false,
) {
    const all = parseAllAssignments(text);

    const own = all.filter((entry) => entry.key === previousKey);

    const last = own.at(-1);

    // Single quotes keep `$` literal at deploy, so an edit must not drop them.
    const quoted = literal || last?.quote === "'";

    // Any other quoting would let `$` expand, silently changing the deployed value.
    if (quoted && value.includes("'") && value.includes("$"))
        throw new Error(
            "This value is single-quoted so its $ stays literal, so it can't also contain '.",
        );

    const formatted = formatEnvValue(value);

    const line = `${key}=${quoted && !value.includes("'") ? `'${value}'` : formatted}`;

    // A rename must not leave a second assignment of the new key behind.
    const stale = all.filter(
        (entry) => entry !== last && (entry.key === previousKey || entry.key === key),
    );

    if (!last) {
        const kept = withoutLines(text, stale);

        const base = kept.length && !kept.endsWith("\n") ? `${kept}\n` : kept;

        return readsAsEdited(text, `${base}${line}\n`, [previousKey, key], [key, value]);
    }

    const lines = text.split("\n");

    lines.splice(last.start, last.end - last.start + 1, line);

    // Line numbers past the replaced range shifted; recompute before dropping duplicates.
    const updated = lines.join("\n");

    const remaining = parseAllAssignments(updated).filter(
        (entry) => (entry.key === previousKey || entry.key === key) && entry.start !== last.start,
    );

    return readsAsEdited(text, withoutLines(updated, remaining), [previousKey, key], [key, value]);
}

export function removeEnvVariable(text: string, key: string) {
    const removed = withoutLines(
        text,
        parseAllAssignments(text).filter((entry) => entry.key === key),
    );

    return readsAsEdited(text, removed, [key]);
}

/** `edited`, once it reads as `text` with `dropped` keys gone and `set` added; throws otherwise. */
function readsAsEdited(text: string, edited: string, dropped: string[], set?: [string, string]) {
    const expected = new Map(
        parseEnvLines(text).flatMap(({ key, value }) =>
            dropped.includes(key) ? [] : [[key, value] as const],
        ),
    );

    if (set) expected.set(...set);

    const actual = parseEnvLines(edited);

    // An earlier value that opens a quote and never closes it can swallow lines up to a quote the edit wrote.
    if (
        actual.length !== expected.size ||
        actual.some(({ key, value }) => expected.get(key) !== value)
    )
        throw new Error(
            "An earlier value opens a quote it never closes, so this edit would change other variables. Close that quote first.",
        );

    return edited;
}

/** Every assignment in order, duplicates included; lines inside a quoted value are skipped. */
export function parseAllAssignments(text: string) {
    // parseEnv drops every carriage return and trims the file's end; neither moves a line, so line
    // numbers stay aligned with `text.split("\n")` for edits.
    const lines = text.replaceAll("\r", "").trimEnd().split("\n");

    const entries: EnvVariable[] = [];

    for (let index = 0; index < lines.length; index += 1) {
        const match = assignment.exec(lines[index] ?? "");

        if (!match?.[1]) continue;

        const { value, quote, end } = unquote(match[2] ?? "", lines, index);

        entries.push({ key: match[1].trimEnd(), value, quote, start: index, end });
        index = end;
    }

    return entries;
}

/**
 * Variables in pasted text: `.env` lines, or a Compose `environment` as a map or a list. Lines inside
 * a quoted value stay as pasted, and names are kept as written so the caller can reject bad ones.
 */
export function parsePastedVariables(text: string) {
    const quoted = new Set(
        parseAllAssignments(text).flatMap(({ start, end }) =>
            Array.from({ length: end - start }, (_, offset) => start + 1 + offset),
        ),
    );

    const lines = text.split("\n");

    const indent = (line: string) => line.length - line.trimStart().length;

    // A bare `KEY:` with deeper-indented lines after it opens a section, like `environment:`.
    const opensSection = (index: number) => {
        const next = lines.slice(index + 1).find((line) => line.trim());

        return next !== undefined && indent(next) > indent(lines[index] ?? "");
    };

    // Lines rewritten from YAML: its quotes only delimit a string, which Compose still interpolates.
    const rewritten = new Set<number>();

    const converted = lines
        .map((line, index) => {
            if (quoted.has(index)) return line;

            const next = line
                .replace(/^\s*-\s+(?=[^\s=#][^=]*=)/u, "")
                .replace(
                    /^(\s*(?:export\s+)?[^\s=#:][^=:]*?)\s*:(?:[ \t]+(?=\S)|[ \t]*$)/u,
                    (match, key: string) =>
                        !line.slice(match.length).trim() && opensSection(index) ? match : `${key}=`,
                );

            if (next !== line) rewritten.add(index);

            return next;
        })
        .join("\n");

    return parseEnvLines(converted).map((entry) =>
        rewritten.has(entry.start) ? { ...entry, quote: undefined } : entry,
    );
}
