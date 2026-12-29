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

    const isPress = ({ key }: KeyboardEvent) =>
        key === "Enter" || key === " ";
</script>

<Button
    {variant}
    {loading}
    {disabled}
    class="touch-none select-none"
    onpointerdown={(event: PointerEvent) => {
        if (event.button === 0) holding = true;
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
        // Screen readers and voice control can't hold: they send a click without a pointer.
        if (event.detail === 0) onhold();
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
