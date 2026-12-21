function scrollerOf(item: HTMLElement) {
    let element = item.parentElement;

    while (element && !/auto|scroll/u.test(getComputedStyle(element).overflow))
        element = element.parentElement;

    return element;
}

/**
 * Attach to a scrolling list's active item to keep it in view. Moves only that list's scroller:
 * scrollIntoView would also shift clipped ancestors, like the canvas around the details panel.
 */
export function revealInScroller(item: HTMLElement) {
    const scroller = scrollerOf(item);

    if (!scroller) return;

    // Observing runs it once laid out, and again when a list still opening gets its real size.
    const observer = new ResizeObserver(() => {
        const box = scroller.getBoundingClientRect();
        const { left, right, top, bottom, width, height } = item.getBoundingClientRect();

        if (left < box.left || right > box.right)
            scroller.scrollLeft += left - box.left - (box.width - width) / 2;

        if (top < box.top || bottom > box.bottom)
            scroller.scrollTop += top - box.top - (box.height - height) / 2;
    });

    observer.observe(scroller);

    return () => observer.disconnect();
}
