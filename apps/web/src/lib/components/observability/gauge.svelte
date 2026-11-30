<script lang="ts">
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { splitUnit } from "$lib/observability";

    let {
        label,
        value,
        max,
        text,
        color,
        loading = false,
    }: {
        label: string;
        value: number | null;
        /** Full scale of the ring; it stays empty when this is 0. */
        max: number;
        text: string;
        color: string;
        loading?: boolean;
    } = $props();

    const filled = $derived(
        max > 0
            ? Math.min(Math.max((100 * (value ?? 0)) / max, 0), 100)
            : 0,
    );

    const parts = $derived(splitUnit(text));
</script>

{#if loading}
    <Skeleton loading label={`Loading ${label}`}>
        <div class="size-44 rounded-full">Loading {label}</div>
    </Skeleton>
{:else}
    <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value ?? undefined}
        aria-valuetext={text}
        class="relative size-44"
    >
        <svg
            viewBox="0 0 100 100"
            class="size-full -rotate-90"
            aria-hidden="true"
        >
            <circle
                cx="50"
                cy="50"
                r="44"
                fill="none"
                stroke-width="7"
                class="stroke-foreground/10"
            />
            <circle
                cx="50"
                cy="50"
                r="44"
                fill="none"
                stroke-width="7"
                pathLength="100"
                stroke-dasharray={`${filled} 100`}
                stroke={color}
                class="transition-[stroke-dasharray] duration-500"
            />
        </svg>
        <div
            class="absolute inset-0 flex flex-col items-center justify-center"
        >
            <span class="text-4xl font-light tabular-nums">
                {parts.number}
            </span>
            <span class="text-base text-muted-foreground">
                {parts.unit}
            </span>
        </div>
    </div>
{/if}
