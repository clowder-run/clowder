/**
 * A heatmap tile's fill: the higher the value, the stronger. Logarithmic, so 1, 5 and 50 each get
 * a shade of their own.
 */
export function heat(
    value: number,
    max: number,
    {
        from = 6,
        to = 32,
        color = "foreground",
    }: { from?: number; to?: number; color?: string } = {},
) {
    const strength = from + ((to - from) * Math.log1p(value)) / Math.log1p(Math.max(1, max));

    return `color-mix(in oklab, var(--${color}) ${strength}%, transparent)`;
}
