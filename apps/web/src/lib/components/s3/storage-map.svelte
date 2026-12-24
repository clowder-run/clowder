<!-- What fills a connection: a tile per bucket, as large as what it stores. -->
<script lang="ts">
    import { heat } from "$lib/components/shared/heat";
    import TileDetails from "$lib/components/shared/tile-details.svelte";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import {
        bytes,
        usageLevel,
        usedOfTotal,
    } from "$lib/observability";
    import { bucketFill, type S3Bucket } from "./s3";
    import { storageTiles } from "./storage-tiles";

    let { buckets }: { buckets: S3Bucket[] } = $props();

    const measured = $derived(
        buckets.flatMap((bucket) =>
            bucket.usage?.size
                ? [{ bucket, size: bucket.usage.size }]
                : [],
        ),
    );

    const total = $derived(
        measured.reduce((sum, { size }) => sum + size, 0),
    );

    const largest = $derived(
        Math.max(...measured.map(({ size }) => size)),
    );

    const height = $derived(measured.length > 1 ? 220 : 96);

    // Laid out for the room there is, so the names fit wherever they can.
    let width = $state(0);

    const tiles = $derived(storageTiles(measured, width, height));
</script>

{#if measured.length}
    <Frame class="min-w-0">
        <FrameHeader class="px-2.5 py-3">
            <FrameTitle class="flex items-center gap-2">
                Storage
                <Badge variant="secondary">{bytes(total)}</Badge>
            </FrameTitle>
        </FrameHeader>
        <FramePanel class="p-2">
            <ul
                class="relative"
                style:height="{height}px"
                bind:clientWidth={width}
            >
                {#each tiles as { item, x, y, ...tile } (item.bucket.resourceId)}
                    {@const { bucket, size } = item}
                    {@const fill = bucketFill(bucket)}
                    {@const stored = bucket.quota
                        ? `${bytes(size)} of ${bytes(bucket.quota)}`
                        : bytes(size)}
                    {@const middle = x + tile.width / 2}
                    <!-- Focusable, so what's in a small tile isn't only for a pointer. -->
                    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                    <li
                        tabindex="0"
                        aria-label="{bucket.name}, {stored}"
                        class="group absolute p-px outline-none hover:z-10 focus-visible:z-10"
                        style:left="{(100 * x) / width}%"
                        style:top="{y}px"
                        style:width="{(100 * tile.width) / width}%"
                        style:height="{tile.height}px"
                    >
                        <div
                            class={[
                                "h-full overflow-hidden rounded-sm text-xs leading-4 tabular-nums group-hover:ring-2 group-hover:ring-primary group-focus-visible:ring-2 group-focus-visible:ring-primary",
                                tile.width > 56 &&
                                    tile.height > 24 &&
                                    "px-2 py-1.5",
                            ]}
                            style:background={heat(
                                (100 * size) / largest,
                                100,
                                { to: 26 },
                            )}
                        >
                            {#if tile.width > 74 && tile.height > 42}
                                <span
                                    class="block truncate font-medium"
                                >
                                    {bucket.name}
                                </span>
                            {/if}
                            {#if tile.width > 56 && tile.height > 24}
                                <span
                                    class={[
                                        "block truncate",
                                        fill !== null &&
                                        usageLevel("disk", fill) ===
                                            "critical"
                                            ? "font-medium text-destructive-foreground"
                                            : "text-foreground/60",
                                    ]}
                                >
                                    {bucket.quota && tile.width > 110
                                        ? usedOfTotal(
                                              size,
                                              bucket.quota,
                                              bytes,
                                          )
                                        : bytes(size)}
                                </span>
                            {/if}
                        </div>
                        <TileDetails
                            align={middle < width * 0.3
                                ? "start"
                                : middle > width * 0.7
                                  ? "end"
                                  : "center"}
                        >
                            <span class="font-medium text-foreground">
                                {bucket.name}
                            </span>
                            <br />
                            {stored}
                        </TileDetails>
                    </li>
                {/each}
            </ul>
        </FramePanel>
    </Frame>
{/if}
