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

/** What to subtract from a wall clock in `timeZone`, read as UTC, to get the time it stands for. */
function zoneOffsets(timeZone: string) {
    const format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
    });

    // Clocks only ever change on a quarter of an hour.
    const known = new Map<number, number>();

    return (time: number) => {
        const quarter = Math.floor(time / 900_000) * 900_000;
        const found = known.get(quarter);

        if (found !== undefined) return found;

        const part = Object.fromEntries(
            format.formatToParts(quarter).map(({ type, value }) => [type, Number(value)]),
        );

        const offset =
            Date.UTC(part.year!, part.month! - 1, part.day, part.hour, part.minute) - quarter;

        known.set(quarter, offset);

        return offset;
    };
}

/** When a schedule runs after `from`, up to `to`, the way the backup agent's `cron.go` reads it. */
export function cronTimes(
    { cron, timeZone }: { cron: string; timeZone: string },
    from: number,
    to: number,
) {
    if (!isCron(cron)) return [];

    const parts = cron.trim().split(/\s+/u);

    const [minutes, hours, days, months, weekdays] = parts.map((part, index) =>
        values(part, fields[index]!.min, fields[index]!.max)!,
    );

    // Cron runs on either the day or the weekday when both are given.
    const eitherDay = !parts[2]!.startsWith("*") && !parts[4]!.startsWith("*");
    const offsetAt = zoneOffsets(timeZone);
    const times: number[] = [];
    const day = 86_400_000;

    // Its days start up to 14 hours before or after UTC's.
    for (let date = Math.floor(from / day) * day - day; date <= to + day; date += day) {
        const midnight = new Date(date);
        const onDay = days!.has(midnight.getUTCDate());
        const weekday = midnight.getUTCDay();
        const onWeekday = weekdays!.has(weekday) || (weekday === 0 && weekdays!.has(7));

        if (
            !months!.has(midnight.getUTCMonth() + 1) ||
            !(eitherDay ? onDay || onWeekday : onDay && onWeekday)
        )
            continue;

        for (const hour of hours!) {
            const wall = date + hour * 3_600_000;

            for (const minute of minutes!) {
                const local = wall + minute * 60_000;
                // Like Go's time.Date where the clock changes: a skipped time moves by the change,
                // and of one that comes twice, only one counts.
                const time = local - offsetAt(local - offsetAt(local));

                if (time > from && time <= to) times.push(time);
            }
        }
    }

    return times.sort((a, b) => a - b);
}
