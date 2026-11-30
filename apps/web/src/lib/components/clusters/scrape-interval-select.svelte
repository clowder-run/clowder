<script lang="ts">
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import {
        DEFAULT_SCRAPE_INTERVAL,
        scrapeIntervals,
        type ScrapeInterval,
    } from "@clowder/workflows/scrape-interval";

    let {
        id,
        value = $bindable(DEFAULT_SCRAPE_INTERVAL),
    }: { id: string; value?: ScrapeInterval } = $props();

    // Recommended first.
    const items = scrapeIntervals.toReversed().map((seconds) => ({
        seconds,
        value: String(seconds),
        label: `${seconds} seconds`,
        note:
            seconds === DEFAULT_SCRAPE_INTERVAL
                ? "Recommended"
                : "Finer charts, about twice the storage",
    }));
</script>

<Select
    value={String(value)}
    {items}
    onValueChange={(next) => {
        const picked = items.find((item) => item.value === next);

        if (picked) value = picked.seconds;
    }}
>
    <SelectTrigger {id} class="max-w-72" aria-label="Scrape interval">
        <SelectValue />
    </SelectTrigger>
    <SelectContent>
        {#each items as item (item.value)}
            <SelectItem value={item.value} label={item.label}>
                <span class="flex items-center gap-2">
                    {item.label}
                    <span class="text-xs text-muted-foreground">
                        {item.note}
                    </span>
                </span>
            </SelectItem>
        {/each}
    </SelectContent>
</Select>
