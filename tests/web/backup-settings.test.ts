import { describe, expect, it } from "vite-plus/test";
import {
    idleInterval,
    keepLabel,
    scheduleLabel,
    simpleCron,
    simpleSchedule,
} from "../../apps/web/src/lib/components/backups/backup-settings";

describe("backup schedules in the forms", () => {
    it.each([
        ["0 3 * * *", { at: "03:00", weekday: null }],
        ["5 23 * * 0", { at: "23:05", weekday: 0 }],
    ])("reads %s as a simple one, and writes it back", (cron, schedule) => {
        expect(simpleSchedule(cron)).toEqual(schedule);
        expect(simpleCron(schedule)).toBe(cron);
    });

    it.each(["0 */6 * * *", "0 3 1 * *", "0 3 * * 1-5", "99 3 * * *", ""])(
        "leaves %s to the cron field",
        (cron) => {
            expect(simpleSchedule(cron)).toBeNull();
            expect(scheduleLabel({ cron })).toBe(cron);
        },
    );

    it("says what is kept", () => {
        expect(keepLabel({ keepDays: 1, keep: {} })).toBe("1 day");
        expect(keepLabel({ keepDays: 30, keep: { weekly: 4, yearly: 1 } })).toBe(
            "30 days, 4 weekly, 1 yearly",
        );
    });
});

describe("looking again while no backup runs", () => {
    it.each([
        [null, 30_000],
        [3_600_000, 30_000],
        [12_000, 12_000],
        [-5_000, 2_000],
        [-3_600_000, 30_000],
    ])("with the next one in %s ms takes %s ms", (wait, interval) => {
        const now = Date.now();
        const nextAt = wait === null ? null : new Date(now + wait);

        expect(idleInterval([{ nextAt }], now)).toBe(interval);
    });
});
