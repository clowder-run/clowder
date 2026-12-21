<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import { clamp, ditherPixels, noise } from "$lib/dither";
    import { prefersReducedMotion } from "svelte/motion";
    import { columns, isLand, nearestLand, rows } from "./world";

    // A cluster to play with: servers on a dithered world map, each linked directly to all the others, like
    // Uncloud's WireGuard mesh. It adds servers by itself until someone does.

    type Server = {
        x: number;
        y: number;
        cores: number;
        added: number;
    };

    const maxServers = 8;

    // Left for visitors to fill: the demo starts over once it has this many.
    const demoServers = 6;

    /** Falkenstein, Ashburn and Singapore. */
    const start: Server[] = [
        { x: 74, y: 19, cores: 6, added: -Infinity },
        { x: 39, y: 25, cores: 8, added: -Infinity },
        { x: 109, y: 41, cores: 4, added: -Infinity },
    ];

    /** The start's, São Paulo, Johannesburg, Mumbai, Dallas and Tokyo, for the demo and the button. Too far apart for
        a server to take two, so one is free until the map is full. */
    const places = [
        ...start,
        { x: 51, y: 50, cores: 8 },
        { x: 80, y: 51, cores: 4 },
        { x: 97, y: 34, cores: 16 },
        { x: 32, y: 28, cores: 8 },
        { x: 123, y: 26, cores: 4 },
    ];

    let servers = $state.raw(start);

    let touched = $state(false);

    let visible = $state(false);

    // Raw, so it stays the same object as in `servers`.
    let hovered = $state.raw<Server>();

    // Bumped when the theme or accent changes, for the canvases to take their new colors.
    let appearance = $state(0);

    let fontReady = $state(false);

    const cores = $derived(
        servers.reduce((sum, server) => sum + server.cores, 0),
    );

    const moving = $derived(visible && !prefersReducedMotion.current);

    const seconds = () => performance.now() / 1000;

    function serverNear({ x, y }: { x: number; y: number }) {
        return servers.find(
            (server) => Math.hypot(server.x - x, server.y - y) < 3.5,
        );
    }

    function add(place: { x: number; y: number; cores: number }) {
        if (servers.length < maxServers && !serverNear(place))
            servers = [...servers, { ...place, added: seconds() }];
    }

    function addNext() {
        const free = places.find((place) => !serverNear(place));

        if (free) add(free);
    }

    /** The square of the map under the pointer. */
    function squareAt(map: HTMLElement, event: MouseEvent) {
        const { left, top, width, height } =
            map.getBoundingClientRect();

        return {
            x: ((event.clientX - left) / width) * columns,
            y: ((event.clientY - top) / height) * rows,
        };
    }

    function clickMap(map: HTMLElement, event: MouseEvent) {
        const square = squareAt(map, event);

        const server = serverNear(square);

        touched = true;

        if (!server) {
            const { x, y } = nearestLand(square.x, square.y);

            add({ x, y, cores: [4, 8, 16][servers.length % 3] });
        } else if (servers.length > 1) {
            servers = servers.filter((other) => other !== server);
            hovered = undefined;
        }
    }

    function paint(
        context: CanvasRenderingContext2D,
        width: number,
        height: number,
        brightness: (x: number, y: number) => number,
    ) {
        context.globalCompositeOperation = "source-over";
        context.globalAlpha = 1;

        context.putImageData(
            new ImageData(
                ditherPixels(width, height, brightness),
                width,
                height,
            ),
            0,
            0,
        );
        context.globalCompositeOperation = "source-in";
        context.fillStyle = getComputedStyle(context.canvas).color;
        context.fillRect(0, 0, width, height);
        context.globalCompositeOperation = "source-over";
    }

    /** A dotted arc, `progress` of the way to `to`, with a light at `light` along it. */
    function drawLink(
        context: CanvasRenderingContext2D,
        from: Server,
        to: Server,
        opacity: number,
        progress: number,
        light: number,
    ) {
        const length = Math.ceil(
            Math.hypot(from.x - to.x, from.y - to.y),
        );

        for (let dot = 2; dot < length * progress - 1; dot++) {
            const along = dot / length;
            const lit = Math.abs(along - light) < 0.035;

            if (!lit && dot % 2) continue;

            context.globalAlpha = lit ? 1 : opacity;
            context.fillRect(
                Math.round(from.x + (to.x - from.x) * along),
                Math.round(
                    from.y +
                        (to.y - from.y) * along -
                        along * (1 - along) * length * 0.16,
                ),
                1,
                1,
            );
        }
    }

    function drawMap(context: CanvasRenderingContext2D) {
        const now = seconds();

        // On white, the palest tone all but disappears.
        const ground = document.documentElement.classList.contains(
            "dark",
        )
            ? 0.25
            : 0.5;

        paint(context, columns, rows, (x, y) => {
            if (!isLand(x, y)) return 0;

            // Both ends of the map are cut off, so they thin out unevenly.
            const north = clamp((y + 1.5 + 4 * noise(x / 6, 3)) / 7);
            const south = clamp((rows - y + 3 * noise(x / 6, 8)) / 6);

            let brightness = ground * north * south;

            for (const server of servers) {
                const distance = Math.hypot(
                    x - server.x,
                    y - server.y,
                );

                const age = now - server.added;

                brightness += 0.5 * Math.exp(-(distance ** 2) / 7);

                if (moving && age < 1)
                    brightness +=
                        0.45 *
                        (1 - age) *
                        Math.exp(-((distance - age * 16) ** 2) / 3);
            }

            return brightness;
        });

        const accent = context.fillStyle;
        const ink = getComputedStyle(document.body).color;
        const newest = servers.at(-1);

        const highlighted =
            hovered ??
            (moving && newest && now - newest.added < 2.2
                ? newest
                : undefined);

        const links = servers.flatMap((to, index) =>
            servers.slice(0, index).map((from) => ({ from, to })),
        );

        // One light at a time, or the map flickers.
        const turn = now / 1.9;

        const travelling = moving && !hovered;

        for (const [index, { from, to }] of links.entries()) {
            const on = from === highlighted || to === highlighted;

            if (hovered && !on) continue;

            context.fillStyle = on ? accent : ink;
            drawLink(
                context,
                to,
                from,
                on
                    ? 0.8
                    : Math.max(0.16, 0.46 - servers.length * 0.045),
                moving ? clamp((now - to.added) * 1.4) : 1,
                travelling &&
                    Math.floor(turn) % links.length === index
                    ? (turn % 1) * 1.4 - 0.1
                    : -1,
            );
        }

        context.globalAlpha = 1;
        context.fillStyle = ink;

        for (const { x, y } of servers)
            context.fillRect(x - 1, y - 1, 2, 2);
    }

    function mapCanvas(canvas: HTMLCanvasElement) {
        const context = canvas.getContext("2d");

        if (!context) return;

        $effect(() => {
            void appearance;
            drawMap(context);

            if (!moving) return;

            const timer = setInterval(() => drawMap(context), 80);

            return () => clearInterval(timer);
        });
    }

    /** The number of cores, as wide as its digits. */
    function numberCanvas(canvas: HTMLCanvasElement) {
        void appearance;
        void fontReady;

        const context = canvas.getContext("2d", {
            willReadFrequently: true,
        });

        if (!context) return;

        const height = 30;
        const font = `800 40px ${getComputedStyle(document.body).fontFamily}`;

        context.font = font;

        const width = Math.ceil(
            context.measureText(`${cores}`).width,
        );

        // Resizing also clears the canvas and its font.
        canvas.width = width;
        canvas.height = height;
        context.font = font;
        context.fillText(`${cores}`, 0, height - 1);

        const { data } = context.getImageData(0, 0, width, height);

        paint(context, width, height, (x, y) =>
            data[(y * width + x) * 4 + 3] > 115
                ? 1.08 -
                  (y / height) * 0.75 +
                  0.3 * noise(x / 8, y / 8)
                : 0,
        );
    }

    $effect(() => {
        void document.fonts
            .load("800 40px Allo")
            .then(() => (fontReady = true));

        const observer = new MutationObserver(
            () => (appearance += 1),
        );

        observer.observe(document.documentElement, {
            attributeFilter: ["class", "data-accent"],
        });

        return () => observer.disconnect();
    });

    $effect(() => {
        if (touched || !moving) return;

        const timer = setInterval(() => {
            if (servers.length < demoServers) addNext();
            else servers = start;
        }, 3000);

        return () => clearInterval(timer);
    });
</script>

<div
    class="flex flex-wrap items-end justify-between gap-x-12 gap-y-8"
>
    <div>
        <h2
            class="text-4xl font-semibold tracking-tight text-balance sm:text-5xl"
        >
            One cluster, any machines.
        </h2>
        <p class="mt-4 text-lg text-muted-foreground">
            Add a machine anywhere. It connects directly to all the
            others.
        </p>
    </div>
    <p
        class="text-muted-foreground sm:text-right"
        aria-live={touched ? "polite" : "off"}
    >
        <canvas
            width="46"
            height="30"
            class="mb-2 block h-22.5 [image-rendering:pixelated] text-primary sm:ms-auto"
            aria-hidden="true"
            {@attach numberCanvas}
        ></canvas>
        <span class="sr-only">{cores}</span>
        cores on
        <span class="font-medium text-foreground">
            {servers.length}
            {servers.length === 1 ? "machine" : "machines"}
        </span>
    </p>
</div>

<!-- Phones see the middle of the map, across the whole screen. -->
<div class="mt-10 overflow-hidden max-sm:-mx-6">
    <div
        role="presentation"
        class={[
            "relative max-sm:left-1/2 max-sm:w-[max(552px,100%)] max-sm:-translate-x-[53%]",
            hovered ? "cursor-pointer" : "cursor-crosshair",
        ]}
        onclick={(event) => clickMap(event.currentTarget, event)}
        onpointermove={(event) => {
            if (event.pointerType === "mouse")
                hovered = serverNear(
                    squareAt(event.currentTarget, event),
                );
        }}
        onpointerleave={() => (hovered = undefined)}
        {@attach (element) => {
            const observer = new IntersectionObserver(
                ([entry]) => (visible = entry.isIntersecting),
            );

            observer.observe(element);

            return () => observer.disconnect();
        }}
    >
        <canvas
            width={columns}
            height={rows}
            class="block w-full [image-rendering:pixelated] text-[color-mix(in_oklab,var(--primary)_75%,var(--foreground))] dark:text-primary"
            aria-hidden="true"
            {@attach mapCanvas}
        ></canvas>
    </div>
</div>
<div class="mt-4 flex flex-wrap items-center justify-end gap-2">
    {#if servers.length >= maxServers}
        <p class="text-sm text-muted-foreground">
            Real clusters can keep growing.
        </p>
    {/if}
    <Button
        variant="ghost"
        class="text-muted-foreground max-[28rem]:w-full"
        onclick={() => {
            touched = true;
            servers = start;
        }}
    >
        Start over
    </Button>
    <Button
        variant="outline"
        class="max-[28rem]:flex-1"
        disabled={servers.length === 1}
        onclick={() => {
            touched = true;
            servers = servers.slice(0, -1);
            hovered = undefined;
        }}
    >
        Remove machine
    </Button>
    <Button
        variant="outline"
        class="max-[28rem]:flex-1"
        disabled={servers.length >= maxServers}
        onclick={() => {
            touched = true;
            addNext();
        }}
    >
        Add machine
    </Button>
</div>
