/**
 * Scrolls to `top`, trying again as content arrives while the page is still too short to reach it.
 * Gives up once the user does anything, so late content never moves them.
 */
export function restoreScroll(node: HTMLElement, top: number) {
    const reach = () => {
        node.scrollTo({ top });

        // Browsers may round a fractional position.
        return node.scrollTop >= top - 1;
    };

    if (reach()) return;

    const controller = new AbortController();

    const observer = new MutationObserver(() => {
        if (reach()) controller.abort();
    });

    controller.signal.addEventListener("abort", () => observer.disconnect());
    observer.observe(node, { childList: true, subtree: true });

    for (const event of ["wheel", "pointerdown", "keydown"])
        window.addEventListener(event, () => controller.abort(), {
            signal: controller.signal,
            passive: true,
        });
}
