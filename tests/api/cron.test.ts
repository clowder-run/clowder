import { cronTimes } from "@clowder/config/cron";
import { describe, expect, it } from "vite-plus/test";

const times = (cron: string, timeZone: string, from: string, hours = 24) =>
    cronTimes({ cron, timeZone }, Date.parse(from), Date.parse(from) + hours * 3_600_000).map(
        (time) => new Date(time).toISOString().slice(0, 16),
    );

// What `apps/backup-agent/cron.go` answers for the same schedules.
describe("when a cron schedule runs", () => {
    it.each([
        ["0 3 * * *", "UTC", "2026-01-10T03:00Z", ["2026-01-11T03:00"]],
        [
            "30 */12 * * *",
            "Asia/Kathmandu",
            "2026-01-10T00:00Z",
            ["2026-01-10T06:45", "2026-01-10T18:45"],
        ],
        ["0 1 * * *", "Pacific/Kiritimati", "2026-01-10T00:00Z", ["2026-01-10T11:00"]],
        // Saturday the 10th, and either the day or the weekday is enough.
        ["0 3 11 * 1", "UTC", "2026-01-10T12:00Z", ["2026-01-11T03:00"]],
        ["0 3 * * 7", "UTC", "2026-01-10T12:00Z", ["2026-01-11T03:00"]],
        ["0 3 * * 1", "UTC", "2026-01-10T12:00Z", []],
        ["0 3 * 2 *", "UTC", "2026-01-10T12:00Z", []],
        // Clocks go from 02:00 to 03:00 on March 8, and from 02:00 back to 01:00 on November 1.
        ["30 2 * * *", "America/New_York", "2026-03-08T00:00Z", ["2026-03-08T06:30"]],
        ["30 1 * * *", "America/New_York", "2026-11-01T00:00Z", ["2026-11-01T05:30"]],
        ["not cron", "UTC", "2026-01-10T00:00Z", []],
    ])("reads %s in %s", (cron, timeZone, from, expected) => {
        expect(times(cron, timeZone, from)).toEqual(expected);
    });
});
