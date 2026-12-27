<!-- Which events a channel gets: each is a button that turns it on or off. -->
<script lang="ts">
    import type { NotificationEvent } from "@clowder/db/schema/index";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import { eventGroups } from "./channels";

    let {
        events = $bindable(),
        disabled = false,
    }: { events: NotificationEvent[]; disabled?: boolean } = $props();

    function toggle(event: NotificationEvent) {
        events = events.includes(event)
            ? events.filter((item) => item !== event)
            : [...events, event];
    }
</script>

<div class="divide-y rounded-xl border bg-background text-sm">
    {#each eventGroups as { label, events: options } (label)}
        <div
            class="flex items-center justify-between gap-3 px-3.5 py-2.5"
            role="group"
            aria-label={label}
        >
            <span class="text-muted-foreground">{label}</span>
            <span
                class="grid max-w-54 min-w-0 flex-1 grid-cols-2 gap-1.5"
            >
                {#each options as option (option.value)}
                    {@const on = events.includes(option.value)}
                    <button
                        type="button"
                        aria-pressed={on}
                        {disabled}
                        onclick={() => toggle(option.value)}
                        class={[
                            "inline-flex h-7 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64",
                            on
                                ? "border-transparent bg-foreground/14 text-foreground hover:bg-foreground/18"
                                : "border-dashed border-input text-muted-foreground hover:bg-accent hover:text-foreground",
                        ]}
                    >
                        {#if on}
                            <Check
                                class="size-3.5 shrink-0 opacity-80"
                                aria-hidden="true"
                            />
                        {/if}
                        {option.label}
                    </button>
                {/each}
            </span>
        </div>
    {/each}
</div>
