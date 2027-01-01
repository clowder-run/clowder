<script lang="ts">
    import { prefersReducedMotion } from "svelte/motion";
    import { buttonVariants } from "$lib/components/ui/button";
    import { cn } from "$lib/utils";

    /*!
     * The octocat, the star and how they move are from Jelly (https://github.com/minwookshin/madeofjelly),
     * the octocat after GitHub's Octicons.
     *
     * MIT License
     *
     * Copyright (c) 2026 Minwook Shin
     * Copyright (c) 2026 GitHub Inc.
     *
     * Permission is hereby granted, free of charge, to any person obtaining a copy
     * of this software and associated documentation files (the "Software"), to deal
     * in the Software without restriction, including without limitation the rights
     * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
     * copies of the Software, and to permit persons to whom the Software is
     * furnished to do so, subject to the following conditions:
     *
     * The above copyright notice and this permission notice shall be included in all
     * copies or substantial portions of the Software.
     *
     * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
     * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
     * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
     * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
     * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
     * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
     * SOFTWARE.
     */

    /** A pill, or an outline button with a `label`. `stars` is missing when GitHub refused to tell at build time. */
    let {
        href,
        stars,
        label,
    }: { href: string; stars?: number; label?: string } = $props();

    const name = $derived(label ?? "GitHub");

    const id = $props.id();

    const count = $derived(
        stars?.toLocaleString("en", {
            notation: "compact",
            maximumFractionDigits: 1,
        }),
    );

    interface Spring {
        x: number;
        v: number;
    }

    // Springs rather than transitions, so leaving halfway turns around without a jump.
    const lift = $state<Spring>({ x: 0, v: 0 });

    const squish = $state<Spring>({ x: 0, v: 0 });

    const follow = $state<Spring>({ x: 0, v: 0 });

    const gaze = $state<Spring>({ x: 0, v: 0 });

    const squeeze = $state<Spring>({ x: 0, v: 0 });

    const starLead = $state<Spring>({ x: 0, v: 0 });

    const starFollow = $state<Spring>({ x: 0, v: 0 });

    /** How far the star's sparkles and blink are, from 0 to 1. */
    let accent = $state(1);

    const accentDuration = 1140;

    let link: HTMLAnchorElement;

    let over = false;

    let pressed = false;

    let active = false;

    /** A quick click still squeezes the octocat for a moment. */
    let holdUntil = 0;

    let frame = 0;

    let last = 0;

    const clamp = (value: number) => Math.min(1, Math.max(0, value));

    const ease = (value: number) => {
        const t = clamp(value);

        return t * t * (3 - 2 * t);
    };

    /** Rises from 0 at `from` to 1 at `peak`, and is back at 0 at `to`. */
    const beat = (from: number, peak: number, to: number) =>
        accent < peak
            ? ease((accent - from) / (peak - from))
            : 1 - ease((accent - peak) / (to - peak));

    const progress = (from: number, to: number) =>
        ease((accent - from) / (to - from));

    function pull(
        spring: Spring,
        target: number,
        stiffness: number,
        damping: number,
        seconds: number,
    ) {
        const steps = Math.ceil(seconds * 240) || 1;

        const step = seconds / steps;

        for (let index = 0; index < steps; index++) {
            spring.v +=
                ((target - spring.x) * stiffness -
                    damping * spring.v) *
                step;
            spring.x += spring.v * step;
        }

        if (
            Math.abs(spring.x - target) >= 0.001 ||
            Math.abs(spring.v) >= 0.015
        )
            return true;

        spring.x = target;
        spring.v = 0;

        return false;
    }

    function tick(now: number) {
        const seconds = Math.min(
            0.04,
            Math.max(0, (now - last) / 1000),
        );

        const shown = Number(active);

        const held = pressed || now < holdUntil;

        const down = Number(held);

        last = now;
        accent = Math.min(
            1,
            accent + (seconds * 1000) / accentDuration,
        );

        const moving = [
            pull(lift, shown, 350, 24, seconds),
            pull(squish, down, 465, 28, seconds),
            pull(follow, shown, 238, 23, seconds),
            // It looks at the star once it's up.
            pull(
                gaze,
                active ? clamp((follow.x - 0.71) / 0.29) : 0,
                246,
                26,
                seconds,
            ),
            pull(squeeze, down, 690, 40, seconds),
            pull(starLead, shown, active ? 143 : 160, 19, seconds),
            pull(starFollow, starLead.x, 575, 41, seconds),
        ].includes(true);

        frame =
            moving || accent < 1 || (held && !pressed)
                ? requestAnimationFrame(tick)
                : 0;
    }

    function update() {
        if (prefersReducedMotion.current) return;

        const next = over || link.matches(":focus-visible");

        if (next !== active) {
            active = next;
            squish.v = active ? 20 : 7;
            lift.v = active ? -3.7 : 0;

            if (active && accent === 1) accent = 0;
        }

        if (frame) return;

        last = performance.now();
        frame = requestAnimationFrame(tick);
    }

    function release() {
        pressed = false;
        over = false;
        holdUntil = 0;
        update();
    }

    const octocat = $derived.by(() => {
        const a = lift.x;

        const b = squish.x;

        const h = follow.x;

        const look = gaze.x;

        const shut = clamp(squeeze.x);

        const turn = look * (1 - 0.72 * shut);

        const open = clamp(h * 1.32 + 0.92 * shut);

        // The same two strokes bend into squeezed eyelids.
        const x = 3.9 - 0.12 * shut;

        const tip = x - 1.28 * shut;

        const end = x + 1.14 * shut;

        const y = 1.22 + 0.24 * shut;

        return {
            body: `translate(${16 + 0.65 * look} ${26 - 1.32 * a + 0.63 * b}) rotate(${-5 * a + 7 * look - 2 * b}) scale(${1 + 0.052 * a + 0.089 * b} ${1 + 0.056 * a - 0.146 * b}) translate(-16 -26)`,
            face: `translate(${0.78 * turn} ${-0.55 * h + 0.24 * shut})`,
            tail: `rotate(${19 * h + 29 * (a - h) - 9 * b} 12 27)`,
            eyes: {
                opacity: open,
                transform: `translate(${16 + 3.08 * turn} ${16.7 - 0.55 * h - 0.25 * turn + 0.25 * shut}) scale(1 ${Math.max(0.06, open)})`,
                "stroke-width": 2.86 - 0.89 * shut,
                d: `M${-end} ${-y}L${-tip} 0L${-end} ${y}M${end} ${-y}L${tip} 0L${end} ${y}`,
            },
        };
    });

    const star = $derived.by(() => {
        const lead = clamp(starLead.x);

        const lag = clamp(starFollow.x);

        const swing = starLead.x - starFollow.x;

        const jump = beat(0.01, 0.31, 0.83) * lead;

        const blink = beat(0.47, 0.537, 0.625) * lag;

        const near = beat(0.05, 0.235, 0.569) * lag;

        const far = beat(0.135, 0.337, 0.68) * lag;

        const mix = (from: string, to: string, amount: number) =>
            `color-mix(in srgb, ${to} ${amount * 100}%, ${from})`;

        const color = mix("#ffc544", "#ffae19", ease(starLead.x));

        return {
            color,
            body: `translate(0 ${-1.22 * jump}) rotate(${-8 * jump + 3 * swing}) scale(${1 + 0.073 * jump}) translate(0 ${-4.6 * swing}) rotate(${-34 * swing - 3.5 * beat(0.16, 0.27, 0.48) * lead}) scale(${1 - 0.185 * swing} ${1 + 0.28 * swing})`,
            eyes: `translate(0 .025) scale(${starFollow.x} ${starFollow.x * (1 - 0.925 * blink)})`,
            smile: `scale(${starFollow.x})`,
            face: lag,
            sparkles: [
                {
                    transform: `translate(${-7.5 - 4 * progress(0.06, 0.56)} ${-6.4 - 4.63 * progress(0.06, 0.53)}) rotate(${69 * accent}) scale(${near})`,
                    opacity: clamp(4 * near),
                    color: mix("#ff602d", "#ff4769", jump),
                },
                {
                    transform: `translate(${8.5 + 4.3 * progress(0.14, 0.64)} ${-6 - 3.38 * progress(0.14, 0.67)}) rotate(${-80 * accent}) scale(${far})`,
                    opacity: clamp(4 * far),
                    color: mix(color, "#977aff", jump),
                },
            ],
        };
    });
</script>

<a
    bind:this={link}
    {href}
    target="_blank"
    rel="noreferrer noopener"
    aria-label={count ? `${name}, ${count} stars` : name}
    class={label
        ? buttonVariants({ variant: "outline", size: "lg" })
        : cn(
              buttonVariants({ variant: "ghost", size: "lg" }),
              "gap-1.5 rounded-full bg-foreground/5 px-3.5 font-semibold hover:bg-foreground/10",
          )}
    onpointerenter={({ pointerType }) => {
        if (pointerType === "touch") return;

        over = true;
        update();
    }}
    onpointerdown={() => {
        pressed = true;
        holdUntil = performance.now() + 125;
        update();
    }}
    onpointerup={() => {
        pressed = false;
        update();
    }}
    onpointerleave={release}
    onpointercancel={release}
    onfocus={update}
    onblur={update}
>
    <svg
        class={[
            "mx-0! size-5.5 overflow-visible opacity-100",
            // Beside "Get started", a phone has no room for it.
            label && "max-sm:hidden",
        ]}
        viewBox="0 0 32 32"
        fill="currentColor"
        aria-hidden="true"
    >
        <mask
            id="{id}-cut"
            maskUnits="userSpaceOnUse"
            x="-2"
            y="-2"
            width="36"
            height="36"
        >
            <rect x="-2" y="-2" width="36" height="36" fill="white" />
            <path
                d="M11.7 34v-6.8c0-2.15.9-3.6 2.05-4.4h4.5c1.15.8 2.05 2.25 2.05 4.4V34Z"
                fill="black"
            />
            <path
                transform={octocat.tail}
                d="M13.4 27.3Q9.5 28.7 7.8 25.4Q6.65 23.1 5.4 23.1"
                fill="none"
                stroke="black"
                stroke-width="2.35"
                stroke-linecap="round"
            />
            <path
                transform={octocat.face}
                d="M6.7 11.5C6.1 9.7 6.05 6.15 7.35 5.91C8.67 5.65 11.13 6.71 12.24 7.53Q16 6.6 19.76 7.53C20.87 6.71 23.33 5.65 24.65 5.91C25.95 6.15 25.9 9.7 25.3 11.5C26.35 12.94 26.78 14.45 26.78 16.25C26.78 21.76 22.51 24 16 24S5.22 21.76 5.22 16.25C5.22 14.45 5.65 12.94 6.7 11.5Z"
                fill="black"
            />
        </mask>
        <g transform={octocat.body}>
            <path
                mask="url(#{id}-cut)"
                d="M16 .65C25.5.65 31.4 6.85 31.4 16.3C31.4 25.66 25.25 31.65 16 31.65S.6 25.66.6 16.3C.6 6.85 6.5.65 16 .65Z"
            />
            <path
                {...octocat.eyes}
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
            />
        </g>
    </svg>
    {label}
    {#if count}
        <svg
            class="mx-0! size-4.5 overflow-visible opacity-100"
            viewBox="-12 -12 24 24"
            aria-hidden="true"
        >
            <g transform={star.body}>
                <g transform="rotate(11)">
                    <path
                        fill={star.color}
                        d="M-3.41-6.13C-2.04-12.45 1.2-13.05 3.51-6.92C4.01-5.59 4.68-5.03 6.15-5.01C12.9-4.91 12.94-1.59 8.23 2.03Q7.02 2.95 7.63 4.86C9.55 11.24 6.34 12.19 1.58 8.98Q.17 8.03-1.83 9.16C-7.46 12.31-9.36 9.94-7.53 4.14Q-7.16 2.86-8.66 1.64C-13.64-2.44-11.43-5.37-5.56-4.85Q-3.74-4.7-3.41-6.13Z"
                    />
                    <path
                        fill="#361141"
                        opacity=".15"
                        d="M-7.53 4.14C-7.83 7.8-5.2 7.39-1.76 5.73Q0 4.82 1.96 5.81C5.44 7.72 8.05 7.91 7.63 4.86C9.55 11.24 6.34 12.19 1.58 8.98Q.17 8.03-1.83 9.16C-7.46 12.31-9.36 9.94-7.53 4.14Z"
                    />
                </g>
                <g
                    opacity={star.face}
                    fill="none"
                    stroke="#31223c"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                >
                    <path
                        transform={star.eyes}
                        stroke-width="1.74"
                        d="M-2.64-.83v1.52M2.64-.83v1.52"
                    />
                    <path
                        transform={star.smile}
                        stroke-width=".95"
                        d="M-1.28 2.42Q0 4.11 1.28 2.42"
                    />
                </g>
                {#each star.sparkles as { color, ...sparkle }, index (index)}
                    <path
                        {...sparkle}
                        fill={color}
                        d="M0-3Q.42-.42 3 0Q.42.42 0 3Q-.42.42-3 0Q-.42-.42 0-3Z"
                    />
                {/each}
            </g>
        </svg>
        <span class="tabular-nums">{count}</span>
    {/if}
</a>
