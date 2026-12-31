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
        <!-- Tabbing out closes it and returns to the button. -->
        <div
            class="flex flex-col gap-3"
            onfocusout={({ relatedTarget }) => {
                // Tab lands on the popover's guards, which only know where to go next from a trigger.
                if (
                    !(relatedTarget instanceof Element) ||
                    !relatedTarget.hasAttribute(
                        "data-shards-ui-focus-guard",
                    )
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
