<!-- Railway's masked value, with reveal and copy on hover; a revealed value sits in a box that wraps. -->
<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import Copy from "$lib/lunicons/CopyIcon.svelte";
    import Eye from "$lib/lunicons/EyeIcon.svelte";
    import EyeOff from "$lib/lunicons/EyeOffIcon.svelte";

    let {
        name,
        value,
        visible,
        disabled = false,
        ontoggle,
        oncopy,
    }: {
        name: string;
        /** Shown while `visible`; `undefined` until it is loaded. */
        value: string | undefined;
        visible: boolean;
        disabled?: boolean;
        ontoggle: () => void;
        oncopy: () => void;
    } = $props();
</script>

<div class="flex min-w-0 items-center gap-2">
    {#if visible}
        <span
            data-slot="variable-value"
            class="min-w-0 rounded-md border bg-background px-2 py-1 font-mono text-sm break-all whitespace-pre-wrap"
        >
            {value || "(empty)"}
        </span>
    {:else}
        <span data-slot="variable-value" class="font-mono text-sm">
            *******
        </span>
    {/if}
    <span class="flex shrink-0">
        <Button
            size="icon-xs"
            variant="ghost"
            aria-label={visible ? `Hide ${name}` : `Show ${name}`}
            class={visible
                ? undefined
                : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"}
            {disabled}
            onclick={ontoggle}
        >
            {#if visible}
                <EyeOff class="size-4" aria-hidden="true" />
            {:else}
                <Eye class="size-4" aria-hidden="true" />
            {/if}
        </Button>
        <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Copy {name}"
            class="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
            {disabled}
            onclick={oncopy}
        >
            <Copy class="size-4" aria-hidden="true" />
        </Button>
    </span>
</div>
