<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Copy from "$lib/lunicons/CopyIcon.svelte";

    let { yaml }: { yaml: string } = $props();

    let copied = $state(false);

    async function copy() {
        try {
            await navigator.clipboard.writeText(yaml);
        } catch {
            return;
        }

        copied = true;
        setTimeout(() => (copied = false), 1500);
    }
</script>

<Button variant="outline" size="sm" onclick={copy}>
    {#if copied}
        <Check class="text-success-foreground" aria-hidden="true" />
    {:else}
        <Copy aria-hidden="true" />
    {/if}
    Copy clowder.yaml
</Button>
