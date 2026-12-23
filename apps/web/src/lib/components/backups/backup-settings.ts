/** A backup's schedule as the forms edit it. */
export type BackupSettings = {
    bucketId: string;
    every: "day" | "week";
    weekday: number;
    at: string;
    timeZone: string;
    keepDays: number;
    pitr: boolean;
};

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
    const { bucketId, every, weekday, at, timeZone, keepDays, pitr } = saved ?? {
        bucketId: buckets.find((bucket) => bucket.isDefault)?.id ?? buckets[0]?.id ?? "",
        every: "day" as const,
        weekday: 0,
        at: "03:00",
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        keepDays: 30,
        pitr: true,
    };

    return { bucketId, every, weekday, at, timeZone, keepDays, pitr };
}

// 4 January 2026 was a Sunday, weekday 0.
export const weekdays = Array.from({ length: 7 }, (_, day) =>
    new Date(Date.UTC(2026, 0, 4 + day)).toLocaleDateString(undefined, {
        weekday: "long",
        timeZone: "UTC",
    }),
);

export function scheduleLabel({ every, weekday, at }: BackupSettings) {
    return every === "week" ? `Every ${weekdays[weekday]} at ${at}` : `Every day at ${at}`;
}

export const keepLabel = (days: number) => (days === 365 ? "1 year" : `${days} days`);
