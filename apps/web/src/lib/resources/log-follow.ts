type Viewport = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

export const atLogBottom = (viewport: Viewport) =>
    viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 40;

/**
 * Tells on each scroll event whether a log view still follows its newest line. Only the reader moving
 * up stops it: rows settling to their measured heights scroll too, but change the height as they do.
 */
export function createLogFollower() {
    let top = 0;
    let height = 0;

    return (viewport: Viewport, following: boolean) => {
        const movedUp = viewport.scrollTop < top && viewport.scrollHeight === height;

        top = viewport.scrollTop;
        height = viewport.scrollHeight;

        return atLogBottom(viewport) || (following && !movedUp);
    };
}
