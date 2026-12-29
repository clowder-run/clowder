<!-- A button that acts only once it has been held down, so a stray click or key press does nothing. -->
<script lang="ts">
    import type { Snippet } from "svelte";
    import Button from "./button.svelte";
    import type { ButtonVariant } from "./button-variants";

    const HOLD_MS = 1000;

    let {
        variant,
        loading = false,
        disabled = false,
        onhold,
        children,
    }: {
        variant?: ButtonVariant;
        loading?: boolean;
        disabled?: boolean;
        onhold: () => void;
        children: Snippet;
    } = $props();

    let holding = $state(false);

    // Whether the last press came from a screen reader, which can't hold.
    let virtual = false;

    // Also stops when it's disabled or its dialog closes halfway.
    $effect(() => {
        if (!holding || loading || disabled) return;

        const timer = setTimeout(() => {
            holding = false;
            onhold();
        }, HOLD_MS);

        return () => clearTimeout(timer);
    });

    const release = () => (holding = false);

    // Presses that TalkBack and VoiceOver simulate have no contact area, or a mouse without pressure.
    const isVirtual = ({
        width,
        height,
        pressure,
        pointerType,
    }: PointerEvent) =>
        (width === 0 && height === 0) ||
        (pointerType === "mouse" && pressure === 0);

    const isPress = ({ key }: KeyboardEvent) =>
        key === "Enter" || key === " ";
</script>

<Button
    {variant}
    {loading}
    {disabled}
    class="touch-none select-none"
    onpointerdown={(event: PointerEvent) => {
        virtual = isVirtual(event);
        if (event.button !== 0 || virtual) return;

        // Touch captures the pointer, so sliding off wouldn't count as leaving.
        if (
            event.target instanceof Element &&
            event.target.hasPointerCapture(event.pointerId)
        )
            event.target.releasePointerCapture(event.pointerId);
        holding = true;
    }}
    onpointerup={release}
    onpointerleave={release}
    onpointercancel={release}
    onblur={release}
    oncontextmenu={(event: MouseEvent) => event.preventDefault()}
    onkeydown={(event: KeyboardEvent) => {
        if (!isPress(event)) return;
        event.preventDefault();
        // A repeat may come from the key press that opened the dialog.
        if (!event.repeat) holding = true;
    }}
    onkeyup={(event: KeyboardEvent) => {
        if (!isPress(event)) return;
        event.preventDefault();
        release();
    }}
    onclick={(event: MouseEvent) => {
        // Other screen readers and voice control send a click without a press.
        if (event.detail === 0 || virtual) onhold();
        virtual = false;
    }}
>
    <span
        class="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
        aria-hidden="true"
    >
        <span
            class={[
                "block h-full origin-left bg-current opacity-25 transition-transform",
                holding
                    ? "scale-x-100 ease-linear"
                    : "scale-x-0 ease-out",
            ]}
            style:transition-duration="{holding ? HOLD_MS : 150}ms"
        ></span>
    </span>
    {@render children()}
</Button>
