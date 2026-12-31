<script lang="ts">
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
        <div class="flex flex-col gap-3">
            <Appearance {...appearance} />
        </div>
    </PopoverPopup>
</Popover>
