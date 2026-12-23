import { parse, type Animation, type Operation, type Recording } from "./recording";

// Capture builds only (scripts/capture-hero.mjs): records what the dashboard does to its DOM while
// the story plays, one entry per animation frame, for player.ts to replay without the dashboard.

const escape = (text: string) =>
    text.replace(/[&<>]/g, (character) => `&#${character.charCodeAt(0)};`);

const ignoredAttributes = new Set(["inert", "href", "target", "tabindex", "autofocus"]);

/** Strips interactivity and tab stops so the recorded dashboard stays selectable without acting live. */
function sanitize(element: Element) {
    for (const item of [element, ...element.querySelectorAll("*")]) {
        if (item.tagName === "A") {
            item.removeAttribute("href");
            item.removeAttribute("target");
        }

        if (item.tagName === "INPUT" || item.tagName === "TEXTAREA") {
            item.setAttribute("readonly", "");
            item.setAttribute("tabindex", "-1");
        }

        if (item.tagName === "BUTTON" || item.tagName === "SELECT" || item.hasAttribute("tabindex"))
            item.setAttribute("tabindex", "-1");

        item.removeAttribute("autofocus");
        item.removeAttribute("inert");
    }
}

/** The element's markup without what only the live page needs: Svelte's marker comments and the charts' keys. */
function markup(element: Element) {
    // SAFETY: cloning an Element always returns an Element of the same kind.
    const clone = element.cloneNode(true) as Element;

    sanitize(clone);

    return clone.outerHTML.replace(/<!--[\s\S]*?-->/g, "").replace(/ data-ts-key="[^"]*"/g, "");
}

export function record(root: HTMLElement) {
    const recording: Recording = { chapters: [], length: 0, frames: [] };
    const ids = new Map<Node, number>();
    const inputs = new Map<HTMLInputElement, string>();
    const attributes = new Map<Element, Set<string>>();
    const parents = new Set<Element>();
    const scrolled = new Set<Element>();
    let animations: [Element, Animation][] = [];
    let nextId = 0;

    function register(element: Element) {
        for (const item of [element, ...element.querySelectorAll("*")]) {
            ids.set(item, nextId++);

            if (item instanceof HTMLInputElement) inputs.set(item, "");
        }
    }

    function childrenOf(parent: Element) {
        const children: (number | string)[] = [];

        function add(html: string) {
            const last = children.at(-1);

            if (typeof last === "string") children[children.length - 1] = last + html;
            else if (html) children.push(html);
        }

        for (const node of parent.childNodes) {
            if (node instanceof Text) add(escape(node.data));

            if (!(node instanceof Element)) continue;

            const id = ids.get(node);

            if (id !== undefined) {
                children.push(id);
                continue;
            }

            const html = markup(node);
            const parsed = parse(html, parent).querySelectorAll("*").length;

            if (parsed !== node.querySelectorAll("*").length + 1)
                throw new Error(`The browser parses this differently than it was built: ${html}`);

            register(node);
            add(html);
        }

        return children;
    }

    function collect(mutations: MutationRecord[]) {
        for (const { type, target, attributeName } of mutations) {
            const element = target instanceof Element ? target : target.parentElement;

            if (!element) continue;

            if (type !== "attributes") parents.add(element);
            else if (attributeName)
                attributes.set(element, (attributes.get(element) ?? new Set()).add(attributeName));
        }
    }

    const observer = new MutationObserver(collect);

    const animate = Element.prototype.animate;

    Element.prototype.animate = function (keyframes, options) {
        if (root.contains(this) && Array.isArray(keyframes) && typeof options === "object")
            animations.push([this, { keyframes, options }]);

        return animate.call(this, keyframes, options);
    };

    root.addEventListener(
        "scroll",
        ({ target }) => target instanceof Element && scrolled.add(target),
        true,
    );

    const html = markup(root);

    register(root);
    observer.observe(root, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
    });

    const startedAt = performance.now();
    const now = () => Math.round(performance.now() - startedAt);

    function flush() {
        collect(observer.takeRecords());

        // An element that left and comes back is sent again as new.
        for (const node of ids.keys()) {
            if (root.contains(node)) continue;
            ids.delete(node);

            if (node instanceof HTMLInputElement) inputs.delete(node);
        }

        const operations: Operation[] = [];
        const known = nextId;

        /** The id of an element the player has by now; one added in this frame arrives up to date. */
        const existing = (element: Element) => {
            const id = ids.get(element);

            return id !== undefined && id < known ? id : undefined;
        };

        for (const parent of parents) {
            const id = existing(parent);

            if (id !== undefined) operations.push([id, childrenOf(parent)]);
        }

        for (const [element, names] of attributes) {
            const id = existing(element);

            if (id === undefined) continue;

            for (const name of names) {
                if (ignoredAttributes.has(name)) continue;

                operations.push([id, name, element.getAttribute(name)]);
            }
        }

        // Typing changes an input's value, not its markup.
        for (const [input, last] of inputs) {
            const id = ids.get(input);

            if (id === undefined || input.value === last) continue;
            inputs.set(input, input.value);
            operations.push([id, "value", input.value]);
        }

        for (const element of scrolled) {
            const id = ids.get(element);

            if (id !== undefined) operations.push([id, Math.round(element.scrollTop)]);
        }

        for (const [element, animation] of animations) {
            const id = ids.get(element);

            if (id !== undefined) operations.push([id, animation]);
        }

        parents.clear();
        attributes.clear();
        scrolled.clear();
        animations = [];

        if (operations.length) recording.frames.push([now(), operations]);
        frame = requestAnimationFrame(flush);
    }

    let frame = requestAnimationFrame(flush);

    return {
        chapter(name: string) {
            recording.chapters.push([name, now()]);
        },
        stop() {
            cancelAnimationFrame(frame);
            observer.disconnect();
            recording.length = now();

            return { html, recording };
        },
    };
}
