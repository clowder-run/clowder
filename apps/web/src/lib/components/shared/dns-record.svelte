<!-- A DNS record to create, as `TYPE → target`, with a button that copies the target. -->
<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import type { DnsRecord } from "$lib/dns";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Copy from "$lib/lunicons/CopyIcon.svelte";

    let {
        record,
        title,
        class: className = "",
    }: {
        record: DnsRecord;
        title?: string;
        class?: string;
    } = $props();

    let copied = $state(false);

    async function copyTarget() {
        await navigator.clipboard.writeText(record.target);
        copied = true;
        setTimeout(() => (copied = false), 1500);
    }
</script>

<p
    class={[
        "flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground",
        className,
    ]}
    {title}
>
    <span class="shrink-0 font-semibold text-foreground">
        {record.type}
    </span>
    <span class="shrink-0">→</span>
    <span class="truncate">{record.target}</span>
    <Button
        size="icon-xs"
        variant="ghost"
        aria-label="Copy {record.target}"
        onclick={() => void copyTarget()}
    >
        {#if copied}
            <Check
                class="size-3.5 text-success-foreground"
                aria-hidden="true"
            />
        {:else}
            <Copy class="size-3.5" aria-hidden="true" />
        {/if}
    </Button>
</p>
