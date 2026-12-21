import { rise } from "@/components/dither";
import { clamp, ditherPixels, noise, spot } from "$lib/dither";

// <lit-dither pattern="rise">: a dithered pattern whose light follows the pointer over the section or
// footer it belongs to (dither.css and landing.css give it its place and square size).

/** Where the light is, in squares, and how much of it shows, from 0 to 1. */
interface Light {
    x: number;
    y: number;
    strength: number;
}

interface LitPattern {
    columns: number;
    rows: number;
    brightness: (x: number, y: number, light: Light) => number;
}

// "?" in Allo at weight 800, 24 by 39.
const glyph = new Path2D(
    "M9.5 26.6Q8.4 26.6 7.9 26.1Q7.4 25.5 7.4 24.4Q7.4 24.2 7.4 24Q7.4 23.8 7.4 23.6Q7.5 21.8 8.1 20.4Q8.7 19 9.6 17.9Q10.5 16.8 11.5 15.9Q12.5 15.1 13.4 14.3Q14.3 13.4 14.9 12.6Q15.5 11.7 15.5 10.7Q15.5 9.6 15 8.8Q14.4 7.9 13.5 7.5Q12.7 7 11.6 7Q10.6 7 9.7 7.3Q8.8 7.7 8.1 8.3Q7.4 9 7 9.8Q6.8 10.2 6.4 10.6Q6 11 5.4 11.2Q4.8 11.4 3.8 11.3Q3.6 11.2 3.4 11.2Q3.3 11.2 3.1 11.1Q3 11.1 2.8 11.1Q2.7 11.1 2.5 11Q2.4 11 2.2 11Q1.3 10.8 0.7 10.4Q0.2 9.9 0.1 9.2Q-0.1 8.6 0.1 7.8Q0.9 5.1 2.6 3.4Q4.3 1.7 6.6 0.8Q9 0 11.6 0Q15.3 0 18.1 1.3Q20.9 2.6 22.5 4.9Q24.1 7.2 24.1 10.3Q24.1 13 22.5 15.2Q20.9 17.4 18.4 18.9Q17.3 19.5 16.4 20.2Q15.5 20.9 15 21.7Q14.4 22.5 14.3 23.6Q14.3 23.8 14.3 24Q14.2 24.3 14.2 24.5Q14.2 25.6 13.7 26.1Q13.2 26.6 12.1 26.6Q11.7 26.6 11.5 26.6Q11.2 26.6 11 26.6Q10.7 26.6 10.5 26.6Q10.3 26.6 10 26.6Q9.8 26.6 9.5 26.6ZM15.3 34.6Q15.2 36.9 14.3 37.9Q13.3 39 10.8 39Q8.3 39 7.3 38Q6.4 36.9 6.3 34.6Q6.3 32.5 7.2 31.3Q8.1 30.1 10.8 30.1Q13.3 30.1 14.3 31.2Q15.3 32.3 15.3 34.6Z",
);

const context = document.createElement("canvas").getContext("2d");

/** The landing page's "?", lit from above until the pointer carries the light. */
const question: LitPattern = {
    columns: 24,
    rows: 39,
    brightness: (x, y, light) => {
        if (!context?.isPointInPath(glyph, x + 0.5, y + 0.5)) return 0;

        const fromAbove = y / 39;
        const fromLight = Math.hypot(x - light.x, y - light.y) / 26;
        const distance = Math.min(1, fromAbove + (fromLight - fromAbove) * light.strength);

        return 1.05 - distance * 0.8 + 0.35 * noise(x / 8, y / 8);
    },
};

const [columns, rows, hills] = rise(160, 20);

/** The end of the page: its hills glow around the pointer. */
const footer: LitPattern = {
    columns,
    rows,
    brightness: (x, y, light) => {
        const glow = 0.58 * spot((x - light.x) / 11, (y - light.y) / 8) + 0.3 * noise(x / 5, y / 5);
        // Gone before the footer's top edge, and dim behind the copyright line.
        const top = clamp((y + 5 * noise(x / 4, 2) - 1) / 7);
        const copyright = 1 - spot((x - 79.5) / 9, (y - 17.5) / 3.5);

        return hills(x, y) + clamp(glow) * top * copyright * light.strength;
    },
};

/** The end of a docs page: the footer's "rise", climbing 20 squares out of it on the right, under the table of contents. */
const climb: LitPattern = {
    columns,
    rows: rows * 2,
    brightness: (x, y, light) => {
        const right = clamp((x - 98) / 12);
        const height = clamp(y / 20 + 0.4 * noise(x / 7, 5) - 0.05);

        const glow =
            (0.36 * height ** 1.6 + 0.35 * noise(x / 8, y / 7) * clamp(height * 3 - 0.5)) *
            right *
            clamp((rows * 2 - y) / 16);

        return Math.max(
            glow,
            y < rows ? 0 : footer.brightness(x, y - rows, { ...light, y: light.y - rows }),
        );
    },
};

const patterns = new Map([
    ["question", question],
    ["rise", footer],
    ["climb", climb],
]);

class LitDither extends HTMLElement {
    pattern = patterns.get(this.getAttribute("pattern") ?? "");
    canvas = document.createElement("canvas");
    light: Light = { x: 0, y: 0, strength: 0 };
    target = this.light;
    frame = 0;
    listeners = new AbortController();
    // The squares are painted in the accent color, so they need painting again when it changes.
    appearance = new MutationObserver(() => this.paint());

    // Drawn when it's about to show, which the footer pattern the docs hide never is.
    nearby = new IntersectionObserver(
        ([entry]) => {
            if (!entry?.isIntersecting) return;

            this.nearby.disconnect();
            this.paint();
            this.appearance.observe(document.documentElement, {
                attributeFilter: ["class", "data-accent"],
            });
        },
        { rootMargin: "50%" },
    );

    connectedCallback() {
        if (!this.pattern) return;

        this.canvas.width = this.pattern.columns;
        this.canvas.height = this.pattern.rows;
        this.replaceChildren(this.canvas);
        this.nearby.observe(this);

        // The docs' pattern sits beside the footer it belongs to.
        const area =
            this.closest<HTMLElement>("section, footer") ?? document.querySelector("footer");

        this.listeners = new AbortController();
        const { signal } = this.listeners;

        area?.addEventListener("pointermove", (event) => this.follow(event), { signal });
        area?.addEventListener("pointerleave", () => this.aim({ ...this.target, strength: 0 }), {
            signal,
        });
    }

    disconnectedCallback() {
        this.listeners.abort();
        this.nearby.disconnect();
        this.appearance.disconnect();
        cancelAnimationFrame(this.frame);
        this.frame = 0;
    }

    follow(event: PointerEvent) {
        const { left, top, width, height } = this.canvas.getBoundingClientRect();

        // Hidden while the docs show the other footer pattern.
        if (!width || matchMedia("(prefers-reduced-motion: reduce)").matches) return;

        this.aim({
            x: clamp((event.clientX - left) / width) * this.canvas.width,
            y: clamp((event.clientY - top) / height) * this.canvas.height,
            strength: 1,
        });
    }

    aim(target: Light) {
        // A light that's off comes on under the pointer instead of travelling there.
        if (this.light.strength === 0) this.light = { ...target, strength: 0 };

        this.target = target;
        this.frame ||= requestAnimationFrame((now) => this.step(now, now));
    }

    /** Moves the light part of the way to its target, until it's there. */
    step(now: number, before: number) {
        const { light, target } = this;
        const part = 1 - Math.exp((before - now) / 120);

        this.light = {
            x: light.x + (target.x - light.x) * part,
            y: light.y + (target.y - light.y) * part,
            strength: light.strength + (target.strength - light.strength) * part,
        };

        const moving =
            Math.hypot(target.x - this.light.x, target.y - this.light.y) > 0.1 ||
            Math.abs(target.strength - this.light.strength) > 0.005;

        if (!moving) this.light = target;

        this.paint();
        this.frame = moving ? requestAnimationFrame((next) => this.step(next, now)) : 0;
    }

    paint() {
        const { pattern, canvas, light } = this;
        const context = canvas.getContext("2d");

        if (!pattern || !context) return;

        const { columns, rows, brightness } = pattern;
        const pixels = ditherPixels(columns, rows, (x, y) => brightness(x, y, light));

        context.putImageData(new ImageData(pixels, columns, rows), 0, 0);
        context.globalCompositeOperation = "source-in";
        context.fillStyle = getComputedStyle(this).color;
        context.fillRect(0, 0, columns, rows);
    }
}

customElements.define("lit-dither", LitDither);
