const relative = new Intl.RelativeTimeFormat(undefined, {
    numeric: "auto",
    style: "short",
});

/** `now` may be a little behind what just happened, which never makes it the future. */
export function ago(value: Date | string, now: number) {
    const seconds = Math.min(0, Math.round((new Date(value).getTime() - now) / 1000));

    const units: [Intl.RelativeTimeFormatUnit, number][] = [
        ["year", 31_536_000],
        ["month", 2_592_000],
        ["week", 604_800],
        ["day", 86_400],
        ["hour", 3_600],
        ["minute", 60],
    ];

    for (const [unit, size] of units) {
        if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
    }

    return "just now";
}

/** h/m/s duration shared by the deployment table and viewer. */
export function formatDurationMs(ms: number) {
    const seconds = Math.max(0, Math.floor(ms / 1000));

    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);

    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;

    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function deploymentDuration(
    createdAt: Date | string,
    finishedAt: Date | string | null,
    now = Date.now(),
) {
    const end = finishedAt ? new Date(finishedAt).getTime() : now;

    return formatDurationMs(end - new Date(createdAt).getTime());
}

export function formatDate(value: Date | string) {
    return new Date(value).toLocaleDateString();
}

/** Elapsed m:ss since `from`, for live progress rows. */
export function elapsed(from: Date | string, now: number) {
    const seconds = Math.max(0, Math.floor((now - new Date(from).getTime()) / 1000));

    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Millisecond-precision clock time for log lines and activity bars. */
export function logTime(value: string | number) {
    return new Date(value).toLocaleString(undefined, {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        fractionalSecondDigits: 3,
        hour12: false,
    });
}

/** Full date + time for search range summaries. */
export function logDateTime(value: string | number) {
    return new Date(value).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "medium",
    });
}

/** datetime-local value (local timezone) for date inputs. */
export function toLocalDateInput(value: Date) {
    return new Date(value.getTime() - value.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 19);
}

/** The local date a log line belongs to, for the line that starts each day. */
export function logDay(value: string | number) {
    return new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" });
}

/** Bytes the way Docker and `uc images` print them: 1000-based, three digits (`1.17GB`). */
export function formatImageSize(bytes: number) {
    const units = ["B", "kB", "MB", "GB", "TB"];
    // Rounded first, so 999,999 bytes becomes 1MB rather than 1000kB.
    const rounded = Number(bytes.toPrecision(3));
    const index = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log10(rounded) / 3)));

    return `${Number((rounded / 1000 ** index).toPrecision(3))}${units[index]}`;
}

export function bytes(value: number | null | undefined) {
    if (value == null) return "—";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];

    const index = Math.min(
        4,
        Math.max(0, Math.floor(Math.log2(Math.max(1, Math.abs(value))) / 10)),
    );

    return `${(Math.abs(value) / 1024 ** index).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[index]}`;
}

const usageLimits = {
    cpu: [65, 90],
    memory: [90, 97],
    disk: [85, 95],
} as const;

export function usageLevel(kind: keyof typeof usageLimits, value: number | null) {
    const [warning, critical] = usageLimits[kind];

    if (value !== null && value >= critical) return "critical";

    return value !== null && value >= warning ? "warning" : "normal";
}

/** Splits a formatted value like "11.1 MiB/s" or "20.8%" into its number and unit. */
export function splitUnit(text: string) {
    const [, number = text, unit = ""] = /^(.*?)\s*([^\d\s.,—-]*)$/.exec(text) ?? [];

    return { number, unit };
}

/** What is used of the whole, with the unit once when both share it: `6.6 / 8 GiB`. */
export function usedOfTotal(
    used: number | null,
    total: number | null,
    format: (value: number | null) => string,
    separator = "/",
) {
    const [part, whole] = [format(used), format(total)];
    const { number, unit } = splitUnit(part);

    return `${unit === splitUnit(whole).unit ? number : part} ${separator} ${whole}`;
}
