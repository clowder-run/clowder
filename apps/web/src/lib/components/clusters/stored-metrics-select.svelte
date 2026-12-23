<script lang="ts">
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import {
        DEFAULT_STORED_METRICS,
        type StoredMetrics,
    } from "@clowder/uncloud/stored-metrics";

    let {
        id,
        value = $bindable(DEFAULT_STORED_METRICS),
    }: { id: string; value?: StoredMetrics } = $props();

    const items: {
        value: StoredMetrics;
        label: string;
        note: string;
    }[] = [
        {
            value: "all",
            label: "All metrics",
            note: "For your own Grafana",
        },
        {
            value: "charted",
            label: "Only what Clowder charts",
            note: "About a tenth of the data",
        },
    ];
</script>

<Select
    {value}
    {items}
    onValueChange={(next) => {
        const picked = items.find((item) => item.value === next);

        if (picked) value = picked.value;
    }}
>
    <SelectTrigger {id} class="max-w-72" aria-label="Stored metrics">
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
