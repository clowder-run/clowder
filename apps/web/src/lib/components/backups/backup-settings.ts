import type { BackupKeep } from "@clowder/db/schema/index";

/** A backup's schedule and retention as the forms edit them. */
export type BackupSettings = {
    bucketId: string;
    cron: string;
    timeZone: string;
    keepDays: number;
    keep: BackupKeep;
    pitr: boolean;
};

/** The volume a backup is of: a resource's, or one no resource has by its name on the cluster. */
export type BackupTarget =
    | { projectId: string; resourceId: string; volume: string }
    | { clusterId: string; volume: string };

export type BackupBucket = {
    id: string;
    name: string;
    isDefault: boolean;
    status: string;
    connection: string;
};

/** What a form starts from: the saved settings, or a nightly backup to the default bucket. */
export function initialSettings(
    buckets: BackupBucket[],
    saved?: BackupSettings | null,
): BackupSettings {
    const { bucketId, cron, timeZone, keepDays, keep, pitr } = saved ?? {
        bucketId: buckets.find((bucket) => bucket.isDefault)?.id ?? buckets[0]?.id ?? "",
        cron: "0 3 * * *",
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        keepDays: 30,
        keep: {},
        pitr: true,
    };

    return { bucketId, cron, timeZone, keepDays, keep: { ...keep }, pitr };
}

/** How soon to look again while nothing runs: right when the schedule starts the next backup. */
export function idleInterval(backups: { nextAt: Date | null }[], now = Date.now()) {
    const waits = backups.flatMap(({ nextAt }) => {
        const wait = nextAt ? nextAt.getTime() - now : Infinity;

        // One that didn't start within a minute is overdue, which can last.
        return wait > -60_000 ? [Math.max(wait, 2_000)] : [];
    });

    return Math.min(30_000, ...waits);
}

// 4 January 2026 was a Sunday, weekday 0.
export const weekdays = Array.from({ length: 7 }, (_, day) =>
    new Date(Date.UTC(2026, 0, 4 + day)).toLocaleDateString(undefined, {
        weekday: "long",
        timeZone: "UTC",
    }),
);

/** A cron schedule that runs once a day or a week, or null for any other. */
export function simpleSchedule(cron: string) {
    const match = /^([0-5]?\d) ([01]?\d|2[0-3]) \* \* (\*|[0-6])$/u.exec(cron.trim());

    if (!match) return null;

    const [, minute, hour, weekday] = match;

    return {
        at: `${hour!.padStart(2, "0")}:${minute!.padStart(2, "0")}`,
        weekday: weekday === "*" ? null : Number(weekday),
    };
}

/** The cron schedule for a time like "03:00" on every day, or on one weekday. */
export function simpleCron({ at, weekday }: { at: string; weekday: number | null }) {
    const [hour, minute] = at.split(":").map(Number);

    return `${minute ?? 0} ${hour ?? 0} * * ${weekday ?? "*"}`;
}

export function scheduleLabel({ cron }: Pick<BackupSettings, "cron">) {
    const simple = simpleSchedule(cron);

    if (!simple) return cron;

    return `Every ${simple.weekday === null ? "day" : weekdays[simple.weekday]} at ${simple.at}`;
}

export const keepRules = [
    { key: "last", label: "Latest" },
    { key: "hourly", label: "Hourly" },
    { key: "daily", label: "Daily" },
    { key: "weekly", label: "Weekly" },
    { key: "monthly", label: "Monthly" },
    { key: "yearly", label: "Yearly" },
] as const;

export function keepLabel({ keepDays, keep }: Pick<BackupSettings, "keepDays" | "keep">) {
    const rules = keepRules.flatMap(({ key, label }) =>
        keep[key] ? [`${keep[key]} ${label.toLowerCase()}`] : [],
    );

    return [`${keepDays} ${keepDays === 1 ? "day" : "days"}`, ...rules].join(", ");
}
