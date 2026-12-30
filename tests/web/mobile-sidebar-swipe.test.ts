import { describe, expect, it } from "vitest";
import {
    AXIS_LOCK_PX,
    CLOSE_COMMIT_RATIO,
    computeBackdropCloseDrag,
    computeOpenDrag,
    computeReleaseDurationMs,
    computeSwipeOriginX,
    EDGE_GUARD_PX,
    findTouchById,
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
        expect(shouldCommitSwipe(0, 288, 0.5, OPEN_COMMIT_RATIO)).toBe(false);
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

    it("cancels reversed swipes instead of keeping pre-reversal velocity", () => {
        // Drag forward from 100 -> 140, then reverse back toward origin (115) before lifting.
        const tracker = new VelocityTracker(100, 0);
        tracker.push(140, 20);
        tracker.push(115, 28);

        const velocity = tracker.velocityX(115, 30);
        expect(velocity).toBeLessThan(0);

        const origin = computeSwipeOriginX(100, 140, 1, false);
        const { displacement } = computeOpenDrag(115 - origin, 288, "left");
        expect(shouldCommitSwipe(displacement, 288, velocity, OPEN_COMMIT_RATIO)).toBe(false);

        // Also handles reversal occurring directly on touchend.
        const endReverse = new VelocityTracker(100, 0);
        endReverse.push(140, 20);
        expect(endReverse.velocityX(115, 28)).toBeLessThan(0);

        // Tiny 1px lift jitter does not erase a brisk forward flick.
        const jitter = new VelocityTracker(100, 0);
        jitter.push(150, 20);
        jitter.push(149, 24);
        expect(jitter.velocityX(149, 26)).toBeGreaterThan(1);
    });

    it("preserves distance and velocity on a single-move quick flick", () => {
        // Opening in-content flick: finger jumps 70px in one touchmove and lifts there.
        const openOrigin = computeSwipeOriginX(100, 170, 1, false);
        expect(openOrigin).toBe(100 + AXIS_LOCK_PX);

        const openTracker = new VelocityTracker(100, 0);
        openTracker.push(170, 20);

        const openMetrics = computeOpenDrag(170 - openOrigin, 288, "left");
        expect(openMetrics.displacement).toBe(70 - AXIS_LOCK_PX);
        expect(
            shouldCommitSwipe(
                openMetrics.displacement,
                288,
                openTracker.velocityX(170, 22),
                OPEN_COMMIT_RATIO,
            ),
        ).toBe(true);

        // Backdrop closing flick: finger jumps -70px in one touchmove and lifts there.
        const closeOrigin = computeSwipeOriginX(340, 270, -1, false);
        expect(closeOrigin).toBe(340 - AXIS_LOCK_PX);

        const closeTracker = new VelocityTracker(340, 0);
        closeTracker.push(270, 20);

        const closeMetrics = computeBackdropCloseDrag(270 - closeOrigin, 288, "left");
        expect(closeMetrics.displacement).toBe(70 - AXIS_LOCK_PX);
        expect(
            shouldCommitSwipe(
                closeMetrics.displacement,
                288,
                -closeTracker.velocityX(270, 22),
                CLOSE_COMMIT_RATIO,
            ),
        ).toBe(true);

        // Edge swipes anchor at startX; slow drags right at slop start at 0 displacement.
        expect(computeSwipeOriginX(10, 60, 1, true)).toBe(10);
        expect(computeSwipeOriginX(100, 108, 1, false)).toBe(108);
    });

    it("matches only the tracked touch identifier across multi-touch events", () => {
        const touches = [
            { identifier: 4, clientX: 120 },
            { identifier: 9, clientX: 310 },
        ];

        expect(findTouchById(touches, 4)).toEqual({ identifier: 4, clientX: 120 });
        expect(findTouchById(touches, 9)).toEqual({ identifier: 9, clientX: 310 });
        expect(findTouchById(touches, 2)).toBeNull();
    });
});
