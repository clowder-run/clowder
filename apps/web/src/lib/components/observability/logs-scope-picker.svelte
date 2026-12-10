<script lang="ts">
    import {
        ComboboxChip,
        ComboboxChips,
        ComboboxChipsInput,
        ComboboxCollection,
        ComboboxEmpty,
        ComboboxItem,
        ComboboxList,
        ComboboxPopup,
        ComboboxPrimitive,
    } from "$lib/components/ui/combobox";
    import type { Snippet } from "svelte";

    let {
        label,
        options,
        value,
        onchange,
        icon,
        max,
    }: {
        label: string;
        options: { id: string; name: string }[];
        value: string[];
        onchange: (ids: string[]) => void;
        icon: Snippet<[string]>;
        /** Further options are disabled once this many are chosen. */
        max?: number;
    } = $props();

    // The popup anchors to the whole chips field, not the small input after the last chip.
    let chips = $state<HTMLElement | null>(null);

    const nameOf = (id: string) =>
        options.find((option) => option.id === id)?.name ?? "";

    const full = $derived(max !== undefined && value.length >= max);
</script>

<!-- Items are ids so the URL values match them; labels come from the option list. -->
<div class="grid min-w-0 gap-1.5">
    <span class="px-0.5 text-xs font-medium text-muted-foreground">
        {label}
    </span>
    <ComboboxPrimitive.Root
        multiple
        items={options.map((option) => option.id)}
        itemToStringLabel={nameOf}
        bind:value={() => value, (next) => onchange(next ?? [])}
        disabled={!options.length}
    >
        <ComboboxChips bind:ref={chips}>
            {#each value as id (id)}
                <ComboboxChip
                    aria-label={nameOf(id)}
                    removeProps={{
                        "aria-label": `Remove ${nameOf(id)}`,
                    }}
                >
                    <span class="flex min-w-0 items-center gap-1.5">
                        {@render icon(id)}
                        <span class="truncate">{nameOf(id)}</span>
                    </span>
                </ComboboxChip>
            {/each}
            <ComboboxChipsInput
                size="sm"
                aria-label={label}
                placeholder={value.length
                    ? ""
                    : `Choose ${label.toLowerCase()}s`}
            />
        </ComboboxChips>
        <ComboboxPopup anchor={chips}>
            <ComboboxEmpty>No matches</ComboboxEmpty>
            <ComboboxList>
                <ComboboxCollection>
                    {#snippet children(id: string)}
                        <ComboboxItem
                            value={id}
                            disabled={full && !value.includes(id)}
                        >
                            <span
                                class="flex min-w-0 items-center gap-2"
                            >
                                {@render icon(id)}
                                <span class="truncate">
                                    {nameOf(id)}
                                </span>
                            </span>
                        </ComboboxItem>
                    {/snippet}
                </ComboboxCollection>
            </ComboboxList>
        </ComboboxPopup>
    </ComboboxPrimitive.Root>
</div>
