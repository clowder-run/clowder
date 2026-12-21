<!-- A faint dithered background for the parent, which needs `relative isolate`; `rise` fills the window instead. Only for screens with nothing to read
     behind it, and for work in progress (`live`). -->
<script lang="ts">
    import { clamp, ditherPixels, noise } from "$lib/dither";
    import { theme } from "$lib/theme.svelte";
    import { prefersReducedMotion } from "svelte/motion";

    const patterns = {
        /** Rises from the bottom, higher towards the sides. */
        rise(x: number, y: number, columns: number, rows: number) {
            const side = Math.abs(x / columns - 0.5) * 2;
            const height = clamp((y / rows - 0.35) / 0.65);

            return (
                height ** 1.5 * (0.55 + 0.6 * side ** 2) +
                0.3 * noise(x / 9, y / 7) * clamp(height * 3)
            );
        },
        /** Fades in from the edges, strongest in the corners. */
        edges(x: number, y: number, columns: number, rows: number) {
            const side = Math.abs(x / columns - 0.5) * 2;
            const end = Math.abs(y / rows - 0.5) * 2;

            return (
                0.9 * side ** 2 +
                0.48 * end ** 2 -
                0.36 +
                0.3 * noise(x / 8, y / 8) * clamp(side * 2 - 0.6)
            );
        },
        /** Drifts upwards in the accent color while something runs. */
        live(
            x: number,
            y: number,
            _columns: number,
            rows: number,
            seconds: number,
        ) {
            return (
                0.75 * clamp(y / rows - 0.15) +
                0.9 * noise(x / 6 - seconds * 0.5, y / 6 + seconds) +
                0.12
            );
        },
    };

    let {
        pattern,
        square = pattern === "rise" ? 16 : 10,
    }: {
        pattern: keyof typeof patterns;
        /** The size of a square, in pixels. */
        square?: number;
    } = $props();

    let width = $state(0);

    let height = $state(0);

    const columns = $derived(Math.ceil(width / square));

    const rows = $derived(Math.ceil(height / square));

    function draw(canvas: HTMLCanvasElement) {
        const context = canvas.getContext("2d");

        if (!context || !columns || !rows) return;

        // Re-run when the theme changes for live patterns so the cached accent color stays in sync.
        if (pattern === "live") void theme.current;

        const color = getComputedStyle(canvas).color;
        const imageData = new ImageData(columns, rows);

        const paint = (seconds: number) => {
            const pixels = ditherPixels(columns, rows, (x, y) =>
                patterns[pattern](x, y, columns, rows, seconds),
            );

            imageData.data.set(pixels);
            context.putImageData(imageData, 0, 0);
            context.globalCompositeOperation = "source-in";
            context.fillStyle = color;
            context.fillRect(0, 0, columns, rows);
        };

        paint(0);

        if (pattern !== "live" || prefersReducedMotion.current)
            return;

        const start = performance.now();

        let timer: number | undefined;

        const stop = () => {
            if (timer === undefined) return;
            window.clearInterval(timer);
            timer = undefined;
        };

        const tick = () => paint((performance.now() - start) / 1000);

        const sync = () => {
            if (document.hidden) {
                stop();
            } else if (timer === undefined) {
                tick();
                timer = window.setInterval(tick, 120);
            }
        };

        sync();
        document.addEventListener("visibilitychange", sync);

        return () => {
            stop();
            document.removeEventListener("visibilitychange", sync);
        };
    }
</script>

<div
    class={[
        "pointer-events-none inset-0 -z-10 overflow-hidden rounded-[inherit]",
        pattern === "rise" ? "fixed" : "absolute",
    ]}
    aria-hidden="true"
    bind:clientWidth={width}
    bind:clientHeight={height}
>
    <!-- The still patterns are black and inverted by the dark theme, so switching it needs no redraw. -->
    <canvas
        width={columns}
        height={rows}
        class={[
            "max-w-none [image-rendering:pixelated]",
            pattern === "live"
                ? "text-primary opacity-30 dark:opacity-20"
                : "text-black opacity-7 dark:opacity-13 dark:invert",
        ]}
        style:width="{columns * square}px"
        style:height="{rows * square}px"
        {@attach draw}
    ></canvas>
</div>
