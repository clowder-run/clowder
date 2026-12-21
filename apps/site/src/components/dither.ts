import { clamp, ditherMask, noise, spot, type Brightness } from "$lib/dither";

// <dither-field pattern="hero">: draws one of the site's dithered patterns as its own mask (dither.css,
// landing.css and 404.astro give it its place, square size and color). 160 squares cover a 2560px window.

const digits = new Path2D(
    "M8 0H14V10H16V14H14V18H9V14H0V10ZM9 6L5 10H9Z" +
        "M26 0A8 9 0 0 1 26 18A8 9 0 0 1 26 0ZM26 4A3.5 5 0 0 0 26 14A3.5 5 0 0 0 26 4Z" +
        "M44 0H50V10H52V14H50V18H45V14H36V10ZM45 6L41 10H45Z",
);

// "$0" in Allo at weight 800, 42 by 30.
const price = new Path2D(
    "M8.9 30Q8.5 30 8.4 29.8Q8.2 29.7 8.2 29.3V27.5Q6.7 27.4 5.2 27Q3.7 26.5 2.4 25.7Q1.2 24.8 0.4 23.5Q0.1 23.1 0 22.8Q-0 22.4 0.1 22.1Q0.2 21.7 0.5 21.4Q0.6 21.3 0.7 21.2Q0.8 21.1 0.9 21Q0.9 20.9 1 20.8Q1.1 20.8 1.2 20.7Q1.3 20.6 1.4 20.4Q2 19.8 2.6 19.8Q3.2 19.8 3.7 20.3Q4.3 20.9 5 21.3Q5.7 21.8 6.5 22.2Q7.4 22.5 8.2 22.6V17.1L6.5 16.8Q4.5 16.3 3.1 15.3Q1.6 14.4 0.9 13Q0.1 11.7 0.1 10Q0.1 8 1.1 6.4Q2.1 4.7 4 3.7Q5.8 2.7 8.2 2.5V0.7Q8.2 0.3 8.4 0.2Q8.5 0 8.9 0Q9 0 9 0Q9.1 0 9.2 0Q9.2 0 9.3 0Q9.4 0 9.5 0Q9.8 0 10 0.2Q10.1 0.3 10.1 0.7V2.5Q11.5 2.6 12.8 3Q14.1 3.4 15.2 4.1Q16.3 4.9 17.1 6Q17.4 6.4 17.4 7Q17.5 7.5 17 8Q16.9 8.1 16.9 8.2Q16.8 8.3 16.7 8.4Q16.6 8.5 16.6 8.6Q16.5 8.7 16.4 8.8Q16.3 8.9 16.2 9Q15.9 9.4 15.5 9.6Q15.2 9.7 14.8 9.6Q14.4 9.6 14 9.3Q13.5 8.8 12.9 8.4Q12.3 8 11.6 7.7Q10.9 7.4 10.1 7.3V12.5L11.4 12.8Q13 13.2 14.4 13.9Q15.7 14.5 16.7 15.5Q17.6 16.4 18.2 17.6Q18.7 18.8 18.7 20.1Q18.7 22.2 17.6 23.8Q16.5 25.4 14.6 26.3Q12.7 27.3 10.1 27.5V29.3Q10.1 29.7 10 29.8Q9.8 30 9.5 30Q9.4 30 9.3 30Q9.2 30 9.2 30Q9.1 30 9 30Q9 30 8.9 30ZM10.1 17.7V22.6Q11 22.5 11.6 22.1Q12.2 21.8 12.5 21.2Q12.9 20.7 12.9 20.1Q12.9 19.3 12.1 18.7Q11.4 18.1 10.1 17.7ZM8.2 12V7.3Q7.4 7.5 6.9 7.8Q6.4 8.1 6.1 8.6Q5.8 9.1 5.8 9.6Q5.8 10.2 6.1 10.6Q6.4 11.1 6.9 11.4Q7.5 11.7 8.2 12ZM41.3 15Q41.3 18.8 40 21.6Q38.7 24.4 36.5 26Q34.2 27.5 31.1 27.5Q28 27.5 25.8 26Q23.5 24.4 22.2 21.6Q21 18.8 21 15Q21 11.2 22.2 8.4Q23.5 5.6 25.8 4Q28 2.5 31.1 2.5Q34.2 2.5 36.5 4Q38.7 5.6 40 8.4Q41.3 11.2 41.3 15ZM26.9 15Q26.9 17.4 27.4 19.1Q27.9 20.8 28.9 21.8Q29.8 22.8 31.1 22.8Q32.4 22.8 33.4 21.8Q34.3 20.8 34.8 19.1Q35.4 17.4 35.4 15Q35.4 12.6 34.8 10.9Q34.3 9.1 33.4 8.1Q32.4 7.2 31.1 7.2Q29.8 7.2 28.9 8.1Q27.9 9.1 27.4 10.9Q26.9 12.6 26.9 15Z",
);

const context = document.createElement("canvas").getContext("2d");

type Pattern = [columns: number, rows: number, brightness: Brightness, tones?: number[]];

/** Rises from the bottom in uneven hills, higher towards the sides. */
export function rise(columns: number, rows: number): Pattern {
    return [
        columns,
        rows,
        (x, y) => {
            const side = clamp(Math.abs(x - (columns - 1) / 2) / (columns * 0.28));
            const hill = 0.5 * noise(x / 9, 5) + 0.22 * noise(x / 4, 9) + 0.12 * side - 0.12;
            const height = clamp(y / rows + hill);

            return (
                height ** 1.7 * (0.55 + 0.5 * side ** 1.5) +
                0.3 * noise(x / 10, y / 7) * clamp(height * 3 - 0.6)
            );
        },
    ];
}

const patterns = new Map<string, Pattern>([
    // Behind the hero dashboard, whose top is at row 18: brightest beside it (35 squares from the
    // middle), gone before the next section and at the sides. Its ragged top climbs next to the copy
    // and stays low under it.
    [
        "hero",
        [
            160,
            62,
            (x, y) => {
                const side = Math.abs(x - 79.5);
                const beside = clamp((side - 33) / 9);
                const top = 15 - 11 * beside * spot((side - 46) / 22, 0) - 9 * noise(x / 7, 2);
                const band = 0.5 * spot(side / 62, (y - 23) / 9);
                const glow = 0.64 * spot((side - 42) / 17, (y - 30) / 15);

                return (
                    (band + glow + 0.4 * noise(x / 8, y / 7) - 0.04) *
                    clamp((y - top) / (5 + 9 * beside)) *
                    clamp((60 - y) / 20) *
                    clamp((80 - side) / 20)
                );
            },
        ],
    ],
    // Behind the phone menu.
    ["menu", rise(40, 30)],
    // The header's bottom edge, in the page's color: solid squares, so the page shows between them.
    ["edge", [160, 4, (x, y) => 0.86 - y * 0.24 + 0.25 * noise(x / 7, 1), [0, 1]]],
    // The pricing page's "$0".
    [
        "free",
        [
            42,
            30,
            (x, y) =>
                context?.isPointInPath(price, x + 0.5, y + 0.5)
                    ? 1.05 - (y / 30) * 0.8 + 0.35 * noise(x / 8, y / 8)
                    : 0,
        ],
    ],
    // The 404 page's number.
    [
        "404",
        [
            52,
            18,
            (x, y) =>
                context?.isPointInPath(digits, x + 0.5, y + 0.5, "evenodd")
                    ? 1 - (y / 18) * 0.8 + 0.4 * noise(x / 9, y / 9)
                    : 0,
        ],
    ],
    // Beside Clowder's name on a comparison page, from the window's edge to where the words start.
    [
        "split",
        [
            80,
            26,
            (x, y) =>
                (0.95 * spot((x - 35) / 13, (y - 11) / 8) + 0.45 * noise(x / 7, y / 6) - 0.06) *
                clamp((50 - x + 5 * noise(3, y / 4)) / 7) *
                clamp((y + 3 * noise(x / 5, 2) - 1) / 5) *
                clamp((21 - y + 5 * noise(x / 4, 9)) / 6),
        ],
    ],
    // Rising out of Clowder's column in the comparison table.
    [
        "plume",
        [
            48,
            14,
            (x, y) => {
                const height = clamp((y - 1) / 13 + 0.9 * noise(x / 5, 3));

                return (
                    (0.62 * height ** 2 + 0.45 * noise(x / 6, y / 5) * clamp(height * 3 - 0.6)) *
                    clamp((y + 3 * noise(x / 3, 6)) / 4)
                );
            },
        ],
    ],
    // A feature card's corner.
    [
        "corner",
        [
            76,
            32,
            (x, y) =>
                (0.8 * spot(x / 33, y / 21) + 0.12 * spot(0, y / 14) + 0.35 * noise(x / 9, y / 9)) *
                clamp((76 - x) / 20),
        ],
    ],
]);

const maskCache = new Map<string, string>();

class DitherField extends HTMLElement {
    connectedCallback() {
        const name = this.getAttribute("pattern") ?? "";
        const pattern = patterns.get(name);

        if (!pattern) return;

        let mask = maskCache.get(name);

        if (mask === undefined) {
            mask = ditherMask(...pattern);
            maskCache.set(name, mask);
        }

        this.style.maskImage = mask;
    }
}

customElements.define("dither-field", DitherField);
