<script lang="ts">
    import { tick } from "svelte";
    import {
        Popover,
        PopoverPopup,
    } from "$lib/components/ui/popover";
    import Appearance, {
        type AppearanceProps,
    } from "./site-appearance.svelte";

    // Without a trigger of its own: the header's button is there before this loads, and keeps its focus.
    let {
        open = $bindable(),
        anchor,
        ...appearance
    }: AppearanceProps & {
        open: boolean;
        anchor: HTMLElement | undefined;
    } = $props();
</script>

<Popover bind:open>
    <PopoverPopup
        align="end"
        class="w-80"
        customAnchor={anchor}
        finalFocus={() => anchor}
        aria-label="Theme"
    >
        <!-- Tabbing out closes it and returns to the button: without a trigger of its own, the popover
             doesn't know what comes next on the page. -->
        <div
            class="flex flex-col gap-3"
            onfocusout={({ currentTarget, relatedTarget }) => {
                if (
                    !(relatedTarget instanceof Node) ||
                    currentTarget.contains(relatedTarget) ||
                    // The popup itself, pressed beside the options.
                    relatedTarget.contains(currentTarget)
                )
                    return;

                open = false;
                void tick().then(() => anchor?.focus());
            }}
        >
            <Appearance {...appearance} />
        </div>
    </PopoverPopup>
</Popover>
