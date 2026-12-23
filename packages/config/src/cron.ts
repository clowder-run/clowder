const fields = [
    { min: 0, max: 59 },
    { min: 0, max: 23 },
    { min: 1, max: 31 },
    { min: 1, max: 12 },
    // Sunday is both 0 and 7.
    { min: 0, max: 7 },
];

/** What a field lists, or null when it isn't one. Reads "*", "5" and "1-5", each with an optional "/2". */
function values(field: string, min: number, max: number) {
    const found = new Set<number>();

    for (const part of field.split(",")) {
        const match = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/u.exec(part);

        if (!match) return null;

        const [, start, end, step] = match;
        const from = start === undefined ? min : Number(start);
        const to = Number(end ?? (start === undefined || step ? max : start));

        if (from < min || to > max || from > to || Number(step ?? 1) < 1) return null;

        for (let value = from; value <= to; value += Number(step ?? 1)) found.add(value);
    }

    return found;
}

/** Whether it's a cron schedule the backup agent can follow; its side is `apps/backup-agent/cron.go`. */
export function isCron(text: string) {
    const parts = text.trim().split(/\s+/u);

    if (parts.length !== fields.length) return false;

    const parsed = parts.map((part, index) => values(part, fields[index]!.min, fields[index]!.max));

    if (parsed.includes(null)) return false;

    // One like February 31 never comes. 2028 is a leap year.
    const longest = Math.max(...[...parsed[3]!].map((month) => new Date(2028, month, 0).getDate()));

    return Math.min(...parsed[2]!) <= longest;
}
