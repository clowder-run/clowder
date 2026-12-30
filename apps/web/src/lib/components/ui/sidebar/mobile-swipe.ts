export type SidebarSide = "left" | "right";

export type SwipeDragMetrics = {
    offsetPx: number;
    progress: number;
    displacement: number;
};

/** Left/right screen bezel zone where iOS Safari initiates back/forward navigation. */
export const EDGE_GUARD_PX = 24;

/** Smaller slop for edge swipes so the drawer responds immediately under the thumb. */
export const EDGE_LOCK_PX = 4;

/** Horizontal movement needed before committing an in-content swipe over vertical scroll. */
export const AXIS_LOCK_PX = 10;

/** Horizontal delta must beat vertical delta by this factor to lock the swipe axis. */
export const AXIS_RATIO = 1.25;

/** Fraction of drawer width dragged to commit opening or closing on a slow release. */
export const OPEN_COMMIT_RATIO = 0.35;

export const CLOSE_COMMIT_RATIO = 0.35;

/** Release velocity (px/ms) in the target direction that commits even below distance threshold. */
export const FLICK_VELOCITY_PX_MS = 0.35;

/** Release velocity (px/ms) in the opposite direction that cancels even past distance threshold. */
export const REVERSE_FLICK_VELOCITY_PX_MS = -0.25;

/** Fallback width matching SIDEBAR_WIDTH_MOBILE (18rem) before the popup is measured. */
export const DEFAULT_DRAWER_WIDTH_PX = 288;

/** Maximum rubber-band pull past fully open so the edge bleed covers any gap. */
export const MAX_OVERSWIPE_PX = 20;

export const MIN_RELEASE_MS = 140;

export const MAX_RELEASE_MS = 340;

const VELOCITY_WINDOW_MS = 100;

const VELOCITY_STALE_MS = 80;

const MIN_VELOCITY_SPAN_MS = 16;

const REVERSAL_SLOP_PX = 4;

const INTERACTIVE_SELECTOR =
    'button, a, input, select, textarea, label, summary, [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="tab"]';

const ALWAYS_EXCLUDED_SELECTOR =
    'input[type="range"], [role="slider"], [data-slot="cropper"], [data-no-sidebar-swipe]';

const CONTENT_EXCLUDED_SELECTOR = ".svelte-flow, .cm-editor, .xterm";

const BLOCKING_OVERLAY_SELECTOR = [
    '[data-shards-ui-portal] [role="dialog"]:not([hidden])',
    '[data-shards-ui-portal] [role="alertdialog"]:not([hidden])',
    '[data-shards-ui-portal] [role="menu"]:not([hidden])',
    '[data-shards-ui-portal] [role="listbox"]:not([hidden])',
].join(", ");

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

export function targetElement(target: EventTarget | null): Element | null {
    if (target instanceof Element) return target;

    if (target instanceof Node) return target.parentElement;

    return null;
}

export function findTouchById<T extends { identifier: number }>(
    touches: ArrayLike<T>,
    id: number,
): T | null {
    for (let index = 0; index < touches.length; index += 1) {
        const candidate = touches[index];

        if (candidate && candidate.identifier === id) return candidate;
    }

    return null;
}

/** Detects iOS / iPadOS WebKit touch browsers where touchstart preventDefault suppresses edge-back. */
export function isIOSTouchDevice(): boolean {
    const touchPoints = globalThis.navigator?.maxTouchPoints ?? 0;

    if (touchPoints <= 0) return false;

    return Boolean(globalThis.CSS?.supports?.("-webkit-touch-callout", "none"));
}

export function isInEdgeZone(clientX: number, viewportWidth: number, side: SidebarSide): boolean {
    if (side === "left") return clientX <= EDGE_GUARD_PX;

    return clientX >= viewportWidth - EDGE_GUARD_PX;
}

export function isInteractiveElement(target: EventTarget | null): boolean {
    const element = targetElement(target);

    if (!element) return false;

    return Boolean(element.closest(INTERACTIVE_SELECTOR));
}

export function hasBlockingOverlay(doc: Document, ownPopup: HTMLElement | null): boolean {
    const overlays = doc.querySelectorAll(BLOCKING_OVERLAY_SELECTOR);

    for (const overlay of overlays) {
        if (ownPopup && (overlay === ownPopup || ownPopup.contains(overlay))) continue;

        return true;
    }

    return false;
}

export function hasActiveTextSelection(doc: Document): boolean {
    const selection = doc.getSelection();

    return Boolean(selection && !selection.isCollapsed);
}

function canScrollHorizontallyInSwipeDirection(el: Element, side: SidebarSide): boolean {
    const win = el.ownerDocument.defaultView;

    if (!win) return false;

    const overflowX = win.getComputedStyle(el).overflowX;

    if (overflowX !== "auto" && overflowX !== "scroll" && overflowX !== "overlay") return false;

    if (el.scrollWidth <= el.clientWidth + 1) return false;

    if (side === "left") return el.scrollLeft > 1;

    return el.scrollLeft < el.scrollWidth - el.clientWidth - 1;
}

function canScrollElementVertically(
    el: Element,
    isRoot: boolean,
    style: CSSStyleDeclaration,
): boolean {
    if (el.scrollHeight <= el.clientHeight + 1) return false;

    const overflowY = style.overflowY;

    if (isRoot) return overflowY !== "hidden" && overflowY !== "clip";

    return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

/**
 * Scrolls the nearest vertically scrollable ancestor (chaining up to the document)
 * when an iOS edge-guard touchstart prevented native scrolling and the drag went vertical.
 */
export function scrollVerticallyFromTarget(target: EventTarget | null, deltaY: number): boolean {
    if (deltaY === 0) return false;

    const start = targetElement(target);

    if (!start) return false;

    const doc = start.ownerDocument;
    const win = doc.defaultView;

    if (!win) return false;

    const root = doc.scrollingElement;
    let remaining = deltaY;
    let scrolled = false;
    let current: Element | null = start;

    while (current) {
        const isRoot = current === root;
        const style = win.getComputedStyle(current);

        if (canScrollElementVertically(current, isRoot, style)) {
            const before = current.scrollTop;

            current.scrollTo({ top: before + remaining, behavior: "instant" });

            const applied = current.scrollTop - before;

            if (applied !== 0) {
                scrolled = true;
                remaining -= applied;

                if (Math.abs(remaining) < 0.5) return true;
            }
        }

        if (isRoot) return scrolled;

        const overscrollY = style.overscrollBehaviorY;

        if (overscrollY === "contain" || overscrollY === "none") return scrolled;

        current = current.parentElement;
    }

    if (root) {
        const style = win.getComputedStyle(root);

        if (canScrollElementVertically(root, true, style)) {
            const before = root.scrollTop;

            root.scrollTo({ top: before + remaining, behavior: "instant" });

            if (root.scrollTop !== before) return true;
        }
    }

    return scrolled;
}

export function isInsideSwipeExcludedArea(
    target: EventTarget | null,
    side: SidebarSide,
    fromEdge: boolean,
): boolean {
    const element = targetElement(target);

    if (!element) return false;

    if (element.closest(ALWAYS_EXCLUDED_SELECTOR)) return true;

    if (fromEdge) return false;

    if (element.closest(CONTENT_EXCLUDED_SELECTOR)) return true;

    let current: Element | null = element;

    while (current && current !== current.ownerDocument.body) {
        if (canScrollHorizontallyInSwipeDirection(current, side)) return true;

        current = current.parentElement;
    }

    return false;
}

/** Resolves axis lock during a pending swipe gesture. */
export function resolveSwipeAxisLock(
    dx: number,
    dy: number,
    expectedSign: 1 | -1,
    fromEdge: boolean,
): "pending" | "horizontal" | "vertical" {
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (fromEdge && absX >= EDGE_LOCK_PX && absX > absY) {
        return Math.sign(dx) === expectedSign ? "horizontal" : "vertical";
    }

    if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return "pending";

    if (absY * AXIS_RATIO >= absX) return "vertical";

    return Math.sign(dx) === expectedSign ? "horizontal" : "vertical";
}

/** Computes the drag origin at axis lock so slow drags start at 0 without discarding quick flicks. */
export function computeSwipeOriginX(
    startX: number,
    currentX: number,
    expectedSign: 1 | -1,
    fromEdge: boolean,
): number {
    if (fromEdge) return startX;

    const signedDelta = (currentX - startX) * expectedSign;
    const slop = clamp(signedDelta, 0, AXIS_LOCK_PX);

    return startX + expectedSign * slop;
}

export function computeOpenDrag(
    deltaX: number,
    drawerWidth: number,
    side: SidebarSide,
): SwipeDragMetrics {
    const width = drawerWidth > 0 ? drawerWidth : DEFAULT_DRAWER_WIDTH_PX;
    const displacement = side === "left" ? Math.max(0, deltaX) : Math.max(0, -deltaX);

    const damped =
        displacement <= width
            ? displacement
            : width + Math.min(MAX_OVERSWIPE_PX, Math.sqrt(displacement - width) * 1.5);

    const offsetPx = side === "left" ? damped - width : width - damped;
    const progress = clamp(displacement / width, 0, 1);

    return { offsetPx, progress, displacement };
}

export function computeBackdropCloseDrag(
    deltaX: number,
    drawerWidth: number,
    side: SidebarSide,
): SwipeDragMetrics {
    const width = drawerWidth > 0 ? drawerWidth : DEFAULT_DRAWER_WIDTH_PX;
    const displacement = side === "left" ? Math.max(0, -deltaX) : Math.max(0, deltaX);
    const clamped = Math.min(width, displacement);
    const offsetPx = side === "left" ? -clamped : clamped;
    const progress = clamp(1 - displacement / width, 0, 1);

    return { offsetPx, progress, displacement };
}

export function shouldCommitSwipe(
    displacement: number,
    drawerWidth: number,
    directionalVelocity: number,
    commitRatio: number,
): boolean {
    if (displacement <= 0) return false;

    if (directionalVelocity <= REVERSE_FLICK_VELOCITY_PX_MS) return false;

    if (directionalVelocity >= FLICK_VELOCITY_PX_MS) return true;

    const width = drawerWidth > 0 ? drawerWidth : DEFAULT_DRAWER_WIDTH_PX;

    return displacement >= width * commitRatio;
}

export function computeReleaseDurationMs(
    remainingPx: number,
    directionalVelocity: number,
    drawerWidth: number,
): number {
    if (remainingPx <= 0) return MIN_RELEASE_MS;

    if (directionalVelocity > 0.2) {
        return clamp(Math.round(remainingPx / directionalVelocity), MIN_RELEASE_MS, MAX_RELEASE_MS);
    }

    const width = drawerWidth > 0 ? drawerWidth : DEFAULT_DRAWER_WIDTH_PX;
    const fraction = clamp(remainingPx / width, 0, 1);

    return Math.round(MIN_RELEASE_MS + fraction * (MAX_RELEASE_MS - MIN_RELEASE_MS));
}

type TouchSample = {
    x: number;
    time: number;
};

/** Tracks recent horizontal touch samples to measure flick velocity on release. */
export class VelocityTracker {
    #samples: TouchSample[] = [];

    #direction: -1 | 0 | 1 = 0;

    #peak: TouchSample;

    constructor(x: number, time: number) {
        const start = { x, time };

        this.#samples.push(start);
        this.#peak = start;
    }

    push(x: number, time: number): void {
        const sample = { x, time };

        if (this.#direction === 0) {
            const delta = x - this.#peak.x;

            if (delta !== 0) this.#direction = delta > 0 ? 1 : -1;

            this.#peak = sample;
            this.#samples.push(sample);
        } else {
            const progress = (x - this.#peak.x) * this.#direction;

            if (progress >= 0) {
                this.#peak = sample;
                this.#samples.push(sample);
            } else if (-progress >= REVERSAL_SLOP_PX) {
                // Reset the window at the turning point so reversed drags never inherit prior momentum.
                this.#samples = [this.#peak, sample];
                this.#direction = this.#direction === 1 ? -1 : 1;
                this.#peak = sample;
            } else {
                this.#samples.push(sample);
            }
        }

        const cutoff = time - VELOCITY_WINDOW_MS;

        while (this.#samples.length > 2 && this.#samples[0].time < cutoff) {
            this.#samples.shift();
        }
    }

    velocityX(endX: number, endTime: number): number {
        const latest = this.#samples[this.#samples.length - 1];

        if (!latest || endTime - latest.time > VELOCITY_STALE_MS) return 0;

        if (this.#direction !== 0 && (this.#peak.x - endX) * this.#direction >= REVERSAL_SLOP_PX) {
            const span = Math.max(endTime - this.#peak.time, MIN_VELOCITY_SPAN_MS);

            return (endX - this.#peak.x) / span;
        }

        const oldest = this.#samples[0];
        const span = Math.max(endTime - oldest.time, MIN_VELOCITY_SPAN_MS);

        return (endX - oldest.x) / span;
    }
}
