import { describe, expect, it } from "vite-plus/test";
import { logInstant } from "../../packages/api/src/resources/kubernetes-logs";

describe("logInstant", () => {
    it("orders kubelet timestamps by time, whatever their offset and precision", () => {
        const ordered = [
            "2026-12-05T06:06:01+02:00",
            "2026-12-05T04:06:01.0000001Z",
            "2026-12-05T06:06:01.67+02:00",
            "2026-12-05T06:06:01.673387630+02:00",
            "2026-12-05T04:06:02Z",
        ];

        expect(ordered.map(logInstant).toSorted()).toEqual(ordered.map(logInstant));
        expect(logInstant("2026-12-05T06:06:01.67+02:00")).toBe(
            logInstant("2026-12-05T04:06:01.670000000Z"),
        );
    });
});
