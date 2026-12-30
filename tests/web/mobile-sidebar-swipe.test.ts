import { describe, expect, it } from "vitest";
import {
    CLOSE_COMMIT_RATIO,
    computeBackdropCloseDrag,
    computeOpenDrag,
    computeReleaseDurationMs,
    EDGE_GUARD_PX,
    isInEdgeZone,
    MAX_OVERSWIPE_PX,
    MAX_RELEASE_MS,
    MIN_RELEASE_MS,
    OPEN_COMMIT_RATIO,
    resolveSwipeAxisLock,
    shouldCommitSwipe,
    VelocityTracker,
} from "../../apps/web/src/lib/components/ui/sidebar/mobile-swipe";

describe("mobile sidebar swipe math", () => {
    it("detects edge zone on both sides", () => {
        expect(isInEdgeZone(0, 390, "left")).toBe(true);
        expect(isInEdgeZone(EDGE_GUARD_PX, 390, "left")).toBe(true);
        expect(isInEdgeZone(EDGE_GUARD_PX + 1, 390, "left")).toBe(false);

        expect(isInEdgeZone(390, 390, "right")).toBe(true);
        expect(isInEdgeZone(390 - EDGE_GUARD_PX, 390, "right")).toBe(true);
        expect(isInEdgeZone(390 - EDGE_GUARD_PX - 1, 390, "right")).toBe(false);
    });

    it("locks horizontal gestures only when moving in the expected direction past slop", () => {
        expect(resolveSwipeAxisLock(5, 0, 1, false)).toBe("pending");
        expect(resolveSwipeAxisLock(5, 0, 1, true)).toBe("horizontal");
        expect(resolveSwipeAxisLock(-5, 0, 1, true)).toBe("vertical");

        expect(resolveSwipeAxisLock(16, 4, 1, false)).toBe("horizontal");
        expect(resolveSwipeAxisLock(-16, 4, 1, false)).toBe("vertical");
        expect(resolveSwipeAxisLock(10, 12, 1, false)).toBe("vertical");
        expect(resolveSwipeAxisLock(-16, 4, -1, false)).toBe("horizontal");
    });

    it("tracks open drag 1:1 with bounded rubber-band overswipe", () => {
        const start = computeOpenDrag(0, 288, "left");
        expect(start).toEqual({ offsetPx: -288, progress: 0, displacement: 0 });

        const mid = computeOpenDrag(144, 288, "left");
        expect(mid).toEqual({ offsetPx: -144, progress: 0.5, displacement: 144 });

        const full = computeOpenDrag(288, 288, "left");
        expect(full).toEqual({ offsetPx: 0, progress: 1, displacement: 288 });

        const overswipe = computeOpenDrag(600, 288, "left");
        expect(overswipe.offsetPx).toBeGreaterThan(0);
        expect(overswipe.offsetPx).toBeLessThanOrEqual(MAX_OVERSWIPE_PX);
        expect(overswipe.progress).toBe(1);

        const negative = computeOpenDrag(-40, 288, "left");
        expect(negative).toEqual({ offsetPx: -288, progress: 0, displacement: 0 });
    });

    it("tracks open drag symmetrically for right-side drawers", () => {
        const mid = computeOpenDrag(-144, 288, "right");
        expect(mid).toEqual({ offsetPx: 144, progress: 0.5, displacement: 144 });

        const overswipe = computeOpenDrag(-600, 288, "right");
        expect(overswipe.offsetPx).toBeLessThan(0);
        expect(overswipe.offsetPx).toBeGreaterThanOrEqual(-MAX_OVERSWIPE_PX);
        expect(overswipe.progress).toBe(1);
    });

    it("tracks backdrop close drag 1:1 without exceeding drawer bounds", () => {
        expect(computeBackdropCloseDrag(0, 288, "left")).toEqual({
            offsetPx: -0,
            progress: 1,
            displacement: 0,
        });
        expect(computeBackdropCloseDrag(-144, 288, "left")).toEqual({
            offsetPx: -144,
            progress: 0.5,
            displacement: 144,
        });
        expect(computeBackdropCloseDrag(-400, 288, "left")).toEqual({
            offsetPx: -288,
            progress: 0,
            displacement: 400,
        });
        expect(computeBackdropCloseDrag(144, 288, "right")).toEqual({
            offsetPx: 144,
            progress: 0.5,
            displacement: 144,
        });
    });

    it("commits on distance or brisk flick and cancels on reverse flick", () => {
        expect(shouldCommitSwipe(110, 288, 0, OPEN_COMMIT_RATIO)).toBe(true);
        expect(shouldCommitSwipe(80, 288, 0, OPEN_COMMIT_RATIO)).toBe(false);
        expect(shouldCommitSwipe(40, 288, 0.5, OPEN_COMMIT_RATIO)).toBe(true);
        expect(shouldCommitSwipe(200, 288, -0.4, OPEN_COMMIT_RATIO)).toBe(false);
        expect(shouldCommitSwipe(110, 288, 0, CLOSE_COMMIT_RATIO)).toBe(true);
    });

    it("scales release duration with remaining distance and flick velocity", () => {
        expect(computeReleaseDurationMs(0, 0, 288)).toBe(MIN_RELEASE_MS);
        expect(computeReleaseDurationMs(288, 0, 288)).toBe(MAX_RELEASE_MS);

        const fastFlick = computeReleaseDurationMs(200, 1.2, 288);
        const slowRelease = computeReleaseDurationMs(200, 0, 288);
        expect(fastFlick).toBeLessThan(slowRelease);
        expect(fastFlick).toBeGreaterThanOrEqual(MIN_RELEASE_MS);
    });

    it("measures recent flick velocity and drops stale pauses", () => {
        const tracker = new VelocityTracker(0, 100);
        tracker.push(30, 130);
        tracker.push(80, 170);

        expect(tracker.velocityX(100, 190)).toBeCloseTo(100 / 90, 2);

        // Pausing for > 80ms before releasing resets flick velocity to zero.
        expect(tracker.velocityX(100, 300)).toBe(0);
    });
});
