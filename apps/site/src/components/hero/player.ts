import { parse, type Recording } from "./recording";
import recordingUrl from "./recording/story.json?url";

// Replays the recorded dashboard (recording/) over its first frame, which the page ships as HTML.

/** Fills in the times the recording stores relative to its start, like `{time:-20}` minutes. */
function withTimes(json: string) {
    const now = Date.now();

    return json
        .replace(/\{time:(-?\d+)\}/g, (_, minutes: string) =>
            new Date(now + Number(minutes) * 60_000).toLocaleString(undefined, {
                hour: "2-digit",
                minute: "2-digit",
            }),
        )
        .replace(/\{date:(-?\d+)\}/g, (_, seconds: string) =>
            new Date(now + Number(seconds) * 1000).toLocaleString(),
        );
}

/** Turns the recorded icons into backgrounds: Lighthouse gives no score when an <img> goes away as it looks at it. */
function withoutImages(json: string) {
    return json.replace(
        /<img([^>]*?) src=\\"([^"\\]+)\\"([^>]*)>/g,
        String.raw`<i$1 style=\"background:url($2) center/contain no-repeat\"$3></i>`,
    );
}

class HeroPlayer extends HTMLElement {
    #frame = 0;

    #observer: IntersectionObserver | null = null;

    #abort: AbortController | null = null;

    async connectedCallback() {
        const frame = this.querySelector<HTMLElement>(".frame");
        const opening = this.querySelector<HTMLElement>(".hero-dashboard");
        const tabs = [...this.querySelectorAll<HTMLButtonElement>("[data-chapter]")];
        const toggle = this.querySelector<HTMLButtonElement>("[data-toggle-play]");

        if (!frame || !opening) return;

        const response = await fetch(recordingUrl);

        if (!response.ok || !this.isConnected) return;

        // SAFETY: scripts/capture-hero.mjs writes this file from a Recording.
        const { chapters, frames, length } = JSON.parse(
            withoutImages(withTimes(await response.text())),
        ) as Recording;

        const first = opening.cloneNode(true);
        let root = opening;
        let elements: Element[] = [];
        let next = 0;
        let time = 0;

        function adopt(added: ParentNode) {
            elements.push(...added.querySelectorAll("*"));
        }

        function setChildren(parent: Element, children: (number | string)[]) {
            const nodes = children.flatMap((child) => {
                if (typeof child === "number") return elements[child] ?? [];

                const added = parse(child, parent);

                adopt(added);

                return [...added.childNodes];
            });

            const keep = new Set<Node>(nodes);

            for (const node of Array.from(parent.childNodes)) if (!keep.has(node)) node.remove();

            // Elements already in place aren't touched: moving one restarts its animations.
            for (const [index, node] of nodes.entries())
                if (parent.childNodes[index] !== node)
                    parent.insertBefore(node, parent.childNodes[index] ?? null);
        }

        /** Applies everything recorded up to `time`. */
        function advance() {
            for (let late = false; next < frames.length; late = true) {
                const [at, operations] = frames[next] ?? [Infinity, []];

                if (at > time) return;

                // Two recorded frames in one: the browser must see the first for transitions to start.
                if (late) void root.offsetWidth;

                for (const operation of operations) {
                    const element = elements[operation[0]];

                    if (!element) continue;

                    if (operation.length === 3) {
                        const [, attribute, value] = operation;

                        if (value === null) element.removeAttribute(attribute);
                        else element.setAttribute(attribute, value);

                        continue;
                    }

                    const [, change] = operation;

                    if (Array.isArray(change)) setChildren(element, change);
                    else if (typeof change === "number") element.scrollTop = change;
                    else if (root.isConnected) element.animate(change.keyframes, change.options);
                }

                next += 1;
            }
        }

        function rewind() {
            // SAFETY: a clone of the dashboard's root is the same kind of element.
            root = first.cloneNode(true) as HTMLElement;
            elements = [root];
            adopt(root);
            next = 0;
        }

        /** Rebuilds the dashboard off the page as it was at `start`, then shows it. */
        const seek = (start: number) => {
            const shown = this.querySelector(".hero-dashboard");

            rewind();
            time = start;
            advance();
            shown?.replaceWith(root);
        };

        // Reduced motion holds a still chapter, starting on the one with the most to see.
        const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

        let paused = still;

        let visible = true;

        let dragging = false;

        let selected = false;

        const hasSelection = () => {
            const selection = document.getSelection();

            if (!selection || selection.isCollapsed) return false;

            return (
                (selection.anchorNode !== null && frame.contains(selection.anchorNode)) ||
                (selection.focusNode !== null && frame.contains(selection.focusNode))
            );
        };

        function showProgress() {
            const current = chapters.findLastIndex(([, start]) => start <= time);
            const start = chapters[current]?.[1] ?? 0;
            const end = chapters[current + 1]?.[1] ?? length;

            for (const [index, tab] of tabs.entries()) {
                tab.ariaPressed = String(index === current);
                tab.style.setProperty(
                    "--progress",
                    index === current && !paused ? String((time - start) / (end - start)) : "0",
                );
            }
        }

        let last = performance.now();

        const play = (now: number) => {
            // A tab in the background gets no frames; the story waits for it instead of skipping ahead.
            time += Math.min(now - last, 100);
            last = now;

            if (time >= length) seek(0);
            else advance();

            showProgress();
            this.#frame = requestAnimationFrame(play);
        };

        const syncPlayback = () => {
            if (toggle) {
                toggle.ariaPressed = String(paused);
                toggle.setAttribute("aria-label", paused ? "Play demo" : "Pause demo");
            }

            const running = visible && !paused && !dragging && !selected;

            if (running) {
                if (!this.#frame) {
                    last = performance.now();
                    this.#frame = requestAnimationFrame(play);
                }
            } else if (this.#frame) {
                cancelAnimationFrame(this.#frame);
                this.#frame = 0;
            }

            // Spinners and transitions run on their own clock, so they stop and go on with the story.
            // Finished ones are left alone: playing those again would restart them.
            for (const animation of root.getAnimations({ subtree: true }))
                if (animation.playState === "running" && !running) animation.pause();
                else if (animation.playState === "paused" && running) animation.play();
        };

        for (const [index, tab] of tabs.entries())
            tab.onclick = () => {
                seek(chapters[index]?.[1] ?? 0);
                selected = hasSelection();
                showProgress();
                syncPlayback();
            };

        if (toggle)
            toggle.onclick = () => {
                paused = !paused;
                showProgress();
                syncPlayback();
            };

        // Hold playback while the visitor is dragging or holding a text selection inside the preview
        // so the DOM doesn't mutate out from under their cursor.
        this.#abort?.abort();
        this.#abort = new AbortController();
        const { signal } = this.#abort;

        frame.addEventListener(
            "pointerdown",
            (event) => {
                if (event.button !== 0) return;

                dragging = true;
                syncPlayback();
            },
            { signal },
        );

        const release = () => {
            if (!dragging) return;

            dragging = false;
            selected = hasSelection();
            syncPlayback();
        };

        window.addEventListener("pointerup", release, { signal });
        window.addEventListener("pointercancel", release, { signal });
        window.addEventListener("blur", release, { signal });

        document.addEventListener(
            "selectionchange",
            () => {
                const nextSelected = hasSelection();

                if (nextSelected === selected) return;

                selected = nextSelected;
                syncPlayback();
            },
            { signal },
        );

        // The page already shows the first frame, so the story takes over its elements.
        elements = [root];
        adopt(root);

        if (still) tabs.at(-1)?.click();

        this.#observer = new IntersectionObserver(([entry]) => {
            visible = entry?.isIntersecting ?? true;
            syncPlayback();
        });

        this.#observer.observe(this);
        syncPlayback();
    }

    disconnectedCallback() {
        cancelAnimationFrame(this.#frame);
        this.#frame = 0;
        this.#observer?.disconnect();
        this.#observer = null;
        this.#abort?.abort();
        this.#abort = null;
    }
}

customElements.define("hero-player", HeroPlayer);
