<!-- One row of the backup clock: what ran in the last day, and what comes in the next one. -->
<script lang="ts">
    import { cn } from "$lib/utils";
    import X from "phosphor-svelte/lib/XIcon";
    import {
        type Block,
        clockPosition,
        clockTicks,
    } from "./backup-clock";

    let {
        name,
        blocks,
        now,
        log,
        selected,
        onselect,
    }: {
        name: string;
        blocks: Block[];
        now: number;
        /** The stretch a database can go back to any moment of. */
        log?: { from: Date; to: Date } | null;
        /** The picked block's key. */
        selected?: string;
        /** Without it, blocks count volumes and can't be picked. */
        onselect?: (key: string) => void;
    } = $props();

    const at = (time: number) =>
        Math.min(100, Math.max(0, clockPosition(time, now)));

    const clock = (time: number) =>
        new Date(time).toLocaleString(undefined, {
            weekday: "short",
            hour: "2-digit",
            minute: "2-digit",
        });

    function summary(block: Block) {
        const count = (value: number, what: string) =>
            onselect ? what : `${value} ${what}`;

        const parts = block.upcoming
            ? [count(block.volumes, "coming up")]
            : [
                  block.failed && count(block.failed, "failed"),
                  block.running && count(block.running, "running"),
                  block.volumes > block.failed + block.running &&
                      count(
                          block.volumes -
                              block.failed -
                              block.running,
                          block.done ? "backed up" : "stopped",
                      ),
              ].filter(Boolean);

        return `${clock(block.start)}: ${parts.join(", ")}`;
    }

    /** Red for the share that failed. */
    function fill({ failed, running, volumes, done }: Block) {
        const rest = running
            ? "var(--primary)"
            : done
              ? "var(--success)"
              : "var(--muted-foreground)";

        // Never so little that it's missed.
        const share = Math.max(35, (failed / volumes) * 100);

        return failed
            ? `linear-gradient(90deg, var(--destructive) ${share}%, ${rest} ${share}%)`
            : rest;
    }

    const blockClass =
        "absolute top-1/2 flex h-4.5 -translate-y-1/2 items-center justify-center rounded-sm text-[11px] font-semibold tabular-nums";

    const sizeClass = $derived(onselect ? "min-w-2" : "w-4.5");
</script>

<div class="absolute inset-y-0 start-0 end-5">
    {#each clockTicks(now) as tick (tick.getTime())}
        <span
            class="absolute inset-y-0 w-px bg-border"
            style:left="{at(tick.getTime())}%"
        ></span>
    {/each}
    {#if log}
        {@const from = at(log.from.getTime())}
        <span
            class="absolute top-1/2 h-0.75 -translate-y-1/2 bg-success/70"
            style:left="{from}%"
            style:width="{at(log.to.getTime()) - from}%"
            title="Can go back to any moment"
        ></span>
    {/if}
    {#each blocks as block (block.key)}
        {@const label = summary(block)}
        {@const left = `${at(block.start)}%`}
        {@const width = onselect
            ? `${at(block.end) - at(block.start)}%`
            : undefined}
        {#if block.upcoming}
            <span
                role="img"
                aria-label="{name}, {label}"
                title={label}
                class={cn(
                    blockClass,
                    sizeClass,
                    "border border-muted-foreground/70 bg-card text-muted-foreground",
                )}
                style:left
            >
                {onselect ? "" : block.volumes}
            </span>
        {:else if onselect}
            <button
                type="button"
                aria-label="{name}, {label}"
                aria-expanded={selected === block.key}
                title={label}
                class={cn(
                    blockClass,
                    sizeClass,
                    "text-black outline-none hover:ring-2 hover:ring-foreground/60 focus-visible:ring-2 focus-visible:ring-ring aria-expanded:ring-2 aria-expanded:ring-foreground",
                    block.running &&
                        "animate-pulse motion-reduce:animate-none",
                )}
                style:left
                style:width
                style:background={fill(block)}
                onclick={() => onselect(block.key)}
            >
                {#if block.failed}
                    <X class="size-2 shrink-0" aria-hidden="true" />
                {/if}
            </button>
        {:else}
            <span
                role="img"
                aria-label="{name}, {label}"
                title={label}
                class={cn(
                    blockClass,
                    sizeClass,
                    block.running && !block.failed
                        ? "animate-pulse text-primary-foreground motion-reduce:animate-none"
                        : "text-black",
                )}
                style:left
                style:background={fill(block)}
            >
                {block.volumes}
            </span>
        {/if}
    {/each}
    <span
        class="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-foreground/80"
    ></span>
</div>
