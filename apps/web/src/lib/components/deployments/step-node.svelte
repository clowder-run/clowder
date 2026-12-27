<script lang="ts">
    import type { StepState } from "$lib/deployments/steps";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Loader from "$lib/lunicons/Loader2Icon.svelte";
    import Minus from "$lib/lunicons/MinusIcon.svelte";
    import X from "$lib/lunicons/XIcon.svelte";

    let {
        state,
        retrying = false,
    }: { state: StepState | "cancelled"; retrying?: boolean } =
        $props();
</script>

{#if state === "active"}
    <Loader
        class="size-3.5 text-info-foreground motion-safe:animate-spin"
        aria-hidden="true"
    />
{:else if state === "done"}
    <Check
        class="size-3.5 text-success-foreground"
        aria-hidden="true"
    />
{:else if state === "error"}
    <X
        class="size-3.5 text-destructive-foreground"
        aria-hidden="true"
    />
{:else}
    <Minus
        class="size-3.5 {retrying
            ? 'text-warning-foreground'
            : 'text-muted-foreground'}"
        aria-hidden="true"
    />
{/if}
