<script lang="ts">
    import { useStore } from "@xyflow/svelte";
    import { devicePixelRatio } from "svelte/reactivity/window";
    import { gridDots, SNAP_GRID } from "./graph";

    const store = $derived(useStore());

    const scale = $derived(devicePixelRatio.current ?? 1);

    const width = $derived(Math.round(store.width * scale));

    const height = $derived(Math.round(store.height * scale));

    // Set by app.html and the theme switcher on <html>, so a change redraws the dots.
    let color = $state("");

    function trackColor(canvas: HTMLCanvasElement) {
        const read = () => (color = getComputedStyle(canvas).color);
        const observer = new MutationObserver(read);

        read();
        observer.observe(document.documentElement, {
            attributeFilter: ["class"],
        });

        return () => observer.disconnect();
    }

    function draw(canvas: HTMLCanvasElement) {
        const context = canvas.getContext("2d");

        if (!context) return;

        const { x, y, zoom } = store.viewport;

        const gap = SNAP_GRID * zoom * scale;

        const size = Math.max(1, Math.round(scale));

        const columns = gridDots(x * scale, gap, width);

        const rows = gridDots(y * scale, gap, height);

        context.clearRect(0, 0, width, height);
        context.fillStyle = color;

        for (const row of rows) {
            for (const column of columns) {
                context.fillRect(column, row, size, size);
            }
        }
    }
</script>

<!-- Canvas, not Background's SVG pattern: a sub-pixel dot's brightness depends on where it lands, so every dot here fills whole device pixels. -->
<div class="svelte-flow__background svelte-flow__container">
    <!-- No `dark:invert`: a filter this size is composited again on every frame anything above it animates. Pixelated stops fractional browser zoom blurring the dots. -->
    <canvas
        {width}
        {height}
        class="opacity-14 [image-rendering:pixelated] text-black dark:text-white"
        style:width="{width / scale}px"
        style:height="{height / scale}px"
        {@attach trackColor}
        {@attach draw}
    ></canvas>
</div>
