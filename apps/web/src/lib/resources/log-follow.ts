import { elementScroll, type Virtualizer } from "@tanstack/svelte-virtual";

type Viewport = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

export const atLogBottom = (viewport: Viewport) =>
    viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 40;

/**
 * Tells on each scroll event whether a log view still follows its newest line. Only the reader moving
 * up stops it: the virtualizer also scrolls, both ways, while rows settle to their measured heights.
 */
export function createLogFollower() {
    let top = 0;

    return {
        /** The virtualizer's `scrollToFn`, noting where it left the view so that isn't taken for the reader. */
        scrollToFn(
            offset: number,
            options: Parameters<typeof elementScroll>[1],
            virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement>,
        ) {
            elementScroll(offset, options, virtualizer);
            top = virtualizer.scrollElement?.scrollTop ?? top;
        },
        follows(viewport: Viewport, following: boolean) {
            const movedUp = viewport.scrollTop < top;
            top = viewport.scrollTop;

            return atLogBottom(viewport) || (following && !movedUp);
        },
    };
}
