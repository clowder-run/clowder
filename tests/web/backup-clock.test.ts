import { describe, expect, it } from "vite-plus/test";
import {
    type ClockRun,
    clockBlocks,
    clockPosition,
    clockTicks,
} from "../../apps/web/src/lib/components/backups/backup-clock";

const now = Date.parse("2026-01-10T09:30Z");

const at = (hours: number) => new Date(now + hours * 3_600_000);

const run = (hours: number, status: ClockRun["status"] = "completed"): ClockRun => ({
    id: `${hours}-${status}`,
    status,
    startedAt: at(hours),
    finishedAt: status === "running" ? null : at(hours + 0.1),
});

describe("the backup clock", () => {
    it("counts each volume once an hour, and what failed among them", () => {
        const blocks = clockBlocks(
            [
                { runs: [run(-5), run(-4.9, "failed")], upcoming: [at(3).getTime()] },
                { runs: [run(-4.8)], upcoming: [at(3.2).getTime(), at(9).getTime()] },
            ],
            now,
        );

        expect(blocks).toMatchObject([
            { volumes: 2, failed: 1, completed: 2, upcoming: false, start: at(-5).getTime() },
            { volumes: 2, failed: 0, upcoming: true, start: at(3).getTime() },
            { volumes: 1, upcoming: true },
        ]);
        expect(blocks[0]!.runs).toHaveLength(3);
    });

    it("keeps what still runs since before the clock starts, and drops what is older", () => {
        const [block, ...rest] = clockBlocks(
            [{ runs: [run(-30, "running"), run(-26)], upcoming: [] }],
            now,
        );

        expect(rest).toEqual([]);
        expect(block).toMatchObject({ running: 1, start: at(-24).getTime(), end: now });
        expect(clockPosition(block!.start, now)).toBe(0);
    });

    it("tells hours in which everything was stopped", () => {
        expect(clockBlocks([{ runs: [run(-1, "stopped")], upcoming: [] }], now)).toMatchObject([
            { volumes: 1, stopped: 1, completed: 0 },
        ]);
    });

    it("ticks every six hours of the viewer's day", () => {
        const ticks = clockTicks(now);

        expect(ticks).toHaveLength(8);
        expect(ticks.every((tick) => tick.getHours() % 6 === 0 && !tick.getMinutes())).toBe(true);
    });
});
