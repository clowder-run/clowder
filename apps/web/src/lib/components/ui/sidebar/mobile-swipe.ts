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

const INTERACTIVE_SELECTOR =
    'button, a, input, select, textarea, label, summary, [role="button"], [role="link"]';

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
    if (!(target instanceof Element)) return false;

    return Boolean(target.closest(INTERACTIVE_SELECTOR));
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

export function isInsideSwipeExcludedArea(
    target: EventTarget | null,
    side: SidebarSide,
    fromEdge: boolean,
): boolean {
    if (!(target instanceof Element)) return false;

    if (target.closest(ALWAYS_EXCLUDED_SELECTOR)) return true;

    if (fromEdge) return false;

    if (target.closest(CONTENT_EXCLUDED_SELECTOR)) return true;

    let current: Element | null = target;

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

    constructor(x: number, time: number) {
        this.#samples.push({ x, time });
    }

    push(x: number, time: number): void {
        this.#samples.push({ x, time });

        const cutoff = time - VELOCITY_WINDOW_MS;

        while (this.#samples.length > 2 && this.#samples[0].time < cutoff) {
            this.#samples.shift();
        }
    }

    velocityX(endX: number, endTime: number): number {
        const latest = this.#samples[this.#samples.length - 1];

        if (!latest || endTime - latest.time > VELOCITY_STALE_MS) return 0;

        const oldest = this.#samples[0];
        const span = Math.max(endTime - oldest.time, MIN_VELOCITY_SPAN_MS);

        return (endX - oldest.x) / span;
    }
}
