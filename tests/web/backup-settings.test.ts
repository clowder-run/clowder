import { describe, expect, it } from "vite-plus/test";
import {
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
