<script lang="ts" generics="T extends LogRow">
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { logTime } from "$lib/format";
    import {
        logActivity,
        logBucketIndex,
        logSeries,
        stripLogPrefix,
        type LogBucket,
        type LogLevel,
        type LogRow,
    } from "$lib/resources/logs";
    import ArrowDown from "$lib/lunicons/ArrowDownIcon.svelte";
    import Broom from "$lib/lunicons/BroomIcon.svelte";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Copy from "$lib/lunicons/CopyIcon.svelte";
    import {
        atLogBottom,
        createLogFollower,
    } from "$lib/resources/log-follow";
    import {
        logWrap,
        setLogWrap,
    } from "$lib/resources/log-wrap.svelte";
    import WrapText from "$lib/lunicons/WordWrapIcon.svelte";
    import { createVirtualizer } from "@tanstack/svelte-virtual";
    import { tick, untrack, type Snippet } from "svelte";
    import LogActivity from "./log-activity.svelte";
    import LogText from "./log-text.svelte";

    let {
        logs,
        loading = false,
        pending = false,
        follow = true,
        start,
        end,
        highlight = "",
        note = "",
        label = "Log output",
        timeWidth = "12ch",
        formatTime = logTime,
        source,
        details,
        empty,
        actions,
        children,
        level = $bindable(null),
        bucket = $bindable(null),
        clean = $bindable(true),
        following = $bindable(true),
        scroll = $bindable(0),
        entry = $bindable(null),
        viewport = $bindable(),
    }: {
        /** Loaded logs after any text filtering; level and time filters are applied here. */
        logs: T[];
        loading?: boolean;
        pending?: boolean;
        /** Stick to the newest line while the user stays at the bottom. */
        follow?: boolean;
        start?: number;
        end?: number;
        highlight?: string;
        note?: string;
        label?: string;
        timeWidth?: string;
        formatTime?: (value: string) => string;
        source?: (log: T) => string;
        details?: Snippet<[T]>;
        empty?: Snippet;
        actions?: Snippet;
        children?: Snippet;
        level?: LogLevel | null;
        bucket?: LogBucket | null;
        clean?: boolean;
        following?: boolean;
        scroll?: number;
        entry?: string | null;
        viewport?: HTMLDivElement;
    } = $props();

    let copiedId = $state<number | null>(null);

    let copyError = $state("");

    let restored = false;

    const chartStart = $derived(
        bucket?.domainStart ?? start ?? logs[0]?.time ?? 0,
    );

    const chartEnd = $derived(
        bucket?.domainEnd ??
            end ??
            Math.max(chartStart + 1000, logs.at(-1)?.time ?? 0),
    );

    const activity = $derived(
        logActivity(logs, chartStart, chartEnd),
    );

    const selectedRange = $derived(
        bucket ? activity.buckets[bucket.index] : null,
    );

    const visibleLogs = $derived(
        level || bucket
            ? logs.filter(
                  (log) =>
                      (!level || log.level === level) &&
                      (!bucket ||
                          logBucketIndex(
                              log.time,
                              bucket.domainStart,
                              bucket.domainEnd,
                          ) === bucket.index),
              )
            : logs,
    );

    const follower = createLogFollower();

    const virtualizer = createVirtualizer<
        HTMLDivElement,
        HTMLDivElement
    >({
        count: 0,
        getScrollElement: () => viewport ?? null,
        scrollToFn: follower.scrollToFn,
        estimateSize: () => 20,
        overscan: 20,
        paddingStart: 6,
        paddingEnd: 6,
    });

    const measure = (node: HTMLDivElement) =>
        $virtualizer.measureElement(node);

    $effect(() => {
        const rows = visibleLogs;
        void viewport;
        untrack(() =>
            $virtualizer.setOptions({
                count: rows.length,
                getItemKey: (index) => rows[index]!.id,
            }),
        );
    });

    $effect(() => {
        const count = visibleLogs.length;
        const stick = follow && following && !bucket;
        // Wrapping changes every row's height, so find the end again.
        void logWrap.current;

        if (!count || !viewport) return;
        // Restore the saved offset once; later scroll updates come from the user.
        const target = restored ? 0 : untrack(() => scroll);
        restored = true;

        void tick().then(() => {
            if (stick)
                $virtualizer.scrollToIndex(count - 1, {
                    align: "end",
                });
            else if (target > 0 && viewport)
                viewport.scrollTop = target;
        });
    });

    async function selectBucket(index: number | null) {
        if (index !== null && !activity.buckets[index]?.total) return;

        // Capture the domain rather than following a bar whose boundaries shift with live output.
        const next =
            index === null || bucket?.index === index
                ? null
                : {
                      index,
                      domainStart: chartStart,
                      domainEnd: chartEnd,
                  };

        bucket = next;
        entry = null;
        following = next === null;
        scroll = 0;
        await tick();

        if (next && viewport) viewport.scrollTop = 0;
    }

    function onViewportScroll() {
        if (!viewport) return;

        const atBottom = atLogBottom(viewport);
        const stick = follower.follows(viewport, following);

        if (follow && !bucket && following !== stick)
            following = stick;

        const next =
            follow && !bucket && atBottom
                ? 0
                : Math.max(0, Math.round(viewport.scrollTop));

        if (scroll !== next) scroll = next;
    }

    async function copy(log: T) {
        copyError = "";

        try {
            await navigator.clipboard.writeText(log.message);
            copiedId = log.id;
        } catch {
            copyError =
                "Unable to copy. Select the message text to copy it manually.";
        }
    }
</script>

<LogActivity
    {logs}
    {activity}
    {chartStart}
    {chartEnd}
    {start}
    {loading}
    {pending}
    bind:level
    {bucket}
    onSelect={selectBucket}
/>

{@render children?.()}
{#if copyError}<Alert variant="error" class="m-2 shrink-0 px-3 py-2">
        <AlertDescription>{copyError}</AlertDescription>
    </Alert>{/if}

<div
    class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5"
>
    <p class="text-xs text-muted-foreground">
        {visibleLogs.length.toLocaleString()} lines{#if level}
            / {logSeries.find((item) => item.key === level)
                ?.label}{/if}{#if note}<span class="ml-2">
                {note}
            </span>{/if}
    </p>
    {#if selectedRange}
        <p
            class="min-w-0 text-xs text-muted-foreground"
            role="status"
            title="{new Date(
                selectedRange.start,
            ).toLocaleString()} to {new Date(
                selectedRange.end,
            ).toLocaleString()}. The selected range stays fixed while logs arrive."
        >
            {logTime(selectedRange.start)} - {logTime(
                selectedRange.end,
            )}
        </p>
    {/if}
    <div class="flex max-w-full flex-wrap items-center gap-1">
        {#if bucket}<Button
                variant="outline"
                size="xs"
                onclick={() => selectBucket(null)}
            >
                Show all times
            </Button>{/if}
        {#if level}<Button
                variant="ghost"
                size="xs"
                onclick={() => (level = null)}
            >
                Clear level filter
            </Button>{/if}
        {#if follow && !following && !bucket}<Button
                variant="ghost"
                size="xs"
                onclick={() => {
                    following = true;
                    scroll = 0;
                    if (visibleLogs.length)
                        $virtualizer.scrollToIndex(
                            visibleLogs.length - 1,
                            { align: "end" },
                        );
                }}
            >
                <ArrowDown
                    class="size-3"
                    aria-hidden="true"
                />{"Jump to latest"}
            </Button>{/if}
        {@render actions?.()}
        <Button
            variant={logWrap.current ? "secondary" : "ghost"}
            size="icon-xs"
            aria-label="Wrap log lines"
            title="Wrap lines"
            aria-pressed={logWrap.current}
            onclick={() => setLogWrap(!logWrap.current)}
        >
            <WrapText class="size-3.5" aria-hidden="true" />
        </Button>
        <Button
            variant={clean ? "secondary" : "ghost"}
            size="icon-xs"
            aria-label="Hide duplicate timestamps and levels in messages"
            title="Hide duplicate timestamps and levels"
            aria-pressed={clean}
            onclick={() => (clean = !clean)}
        >
            <Broom class="size-3.5" aria-hidden="true" />
        </Button>
    </div>
</div>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (The named scroll region must support keyboard scrolling.) -->
<div
    bind:this={viewport}
    class="@container min-h-0 min-w-0 flex-1 overflow-auto bg-code px-1.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:bg-black/20 {loading ||
    !visibleLogs.length
        ? 'py-1.5'
        : ''}"
    class:has-source={!!source}
    style:--log-time={timeWidth}
    tabindex="0"
    role="region"
    aria-label={label}
    aria-busy={pending}
    onscroll={onViewportScroll}
>
    {#if loading}
        <Skeleton loading label="Loading logs" class="h-full">
            <div class="flex h-full min-h-0 flex-col">
                {#each Array(16) as _, index (index)}
                    <div
                        class="log-row log-placeholder min-h-0 basis-[38px] grid-rows-2 items-center px-1.5 font-mono text-xs md:basis-5 md:grid-rows-1"
                    >
                        <span class="whitespace-nowrap tabular-nums">
                            00:00:00.000
                        </span>
                        <span class="uppercase">INFO</span>
                        {#if source}
                            <span class="truncate">service-name</span>
                        {/if}
                        <span
                            class="log-message truncate"
                            style:width={`${35 + ((index * 19) % 60)}%`}
                        >
                            Loading log output line placeholder
                        </span>
                    </div>
                {/each}
            </div>
        </Skeleton>
    {:else if !visibleLogs.length && logs.length && (level || bucket)}
        <Empty class="h-full">
            <EmptyHeader>
                <EmptyTitle>
                    {bucket
                        ? "No matching logs in this time range"
                        : "No lines at this level"}
                </EmptyTitle><EmptyDescription>
                    Choose another bar, clear the level filter, or
                    show all times to see more loaded logs.
                </EmptyDescription>
            </EmptyHeader>
        </Empty>
    {:else if !visibleLogs.length}
        {@render empty?.()}
    {:else}
        <div
            class="relative w-full"
            style:height={`${$virtualizer.getTotalSize()}px`}
        >
            {#each $virtualizer.getVirtualItems() as row (row.key)}
                {@const log = visibleLogs[row.index]}
                {#if log}
                    <div
                        class="absolute top-0 left-0 min-w-full"
                        class:w-max={!logWrap.current}
                        style:transform={`translateY(${row.start}px)`}
                        data-index={row.index}
                        use:measure
                    >
                        {#snippet line()}
                            <time
                                datetime={log.timestamp}
                                class="whitespace-nowrap text-muted-foreground tabular-nums"
                                title={log.timestamp}
                            >
                                {formatTime(log.timestamp)}
                            </time>
                            <Badge
                                size="sm"
                                variant={log.level === "other"
                                    ? "secondary"
                                    : log.level}
                                class="mt-px w-full h-4 justify-self-start self-start font-mono text-[10px] uppercase tracking-normal"
                            >
                                {log.label ??
                                    (log.level === "other"
                                        ? "INFO"
                                        : log.level)}
                            </Badge>
                            {#if source}<span
                                    class="min-w-0 truncate text-muted-foreground"
                                    title={source(log)}
                                >
                                    {source(log)}
                                </span>{/if}
                            <span
                                class="log-message min-w-0 whitespace-pre-wrap wrap-anywhere"
                            >
                                <LogText
                                    text={clean
                                        ? stripLogPrefix(log.message)
                                        : log.message}
                                    {highlight}
                                />
                            </span>
                        {/snippet}
                        {#if !details}
                            <div
                                class="log-row rounded-sm px-1.5 py-px font-mono text-xs leading-[18px] hover:bg-muted/50 pointer-coarse:min-h-6"
                                class:nowrap={!logWrap.current}
                                class:text-muted-foreground={log.muted}
                            >
                                {@render line()}
                            </div>
                        {:else}
                            <details
                                class="group rounded-md open:bg-muted/50"
                                name="log-entry"
                                bind:open={
                                    () => entry === log.key,
                                    (open) => {
                                        if (open) entry = log.key;
                                        else if (entry === log.key)
                                            entry = null;
                                    }
                                }
                            >
                                <!-- Selecting text inside a row shouldn't toggle it. -->
                                <summary
                                    class="log-row cursor-pointer list-none rounded-sm px-1.5 py-px font-mono text-xs leading-[18px] outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-6"
                                    class:nowrap={!logWrap.current}
                                    class:text-muted-foreground={log.muted}
                                    onclick={(event) => {
                                        if (
                                            getSelection()?.toString()
                                        )
                                            event.preventDefault();
                                    }}
                                >
                                    {@render line()}
                                </summary>
                                {#if entry === log.key}
                                    <div
                                        class="sticky left-1.5 w-[100cqw] space-y-2 border-t border-border px-3 py-2"
                                    >
                                        <div
                                            class="flex flex-wrap items-start justify-between gap-2"
                                        >
                                            <dl
                                                class="grid min-w-0 gap-x-4 gap-y-1 text-xs sm:grid-cols-2 [&_dt]:mr-1"
                                            >
                                                <div>
                                                    <dt
                                                        class="inline text-muted-foreground"
                                                    >
                                                        Time
                                                    </dt>
                                                    <dd
                                                        class="inline font-mono wrap-anywhere"
                                                    >
                                                        {log.timestamp}
                                                    </dd>
                                                </div>
                                                {@render details?.(
                                                    log,
                                                )}
                                            </dl>
                                            <Button
                                                variant="outline"
                                                size="xs"
                                                onclick={() =>
                                                    copy(log)}
                                            >
                                                {#if copiedId === log.id}<Check
                                                        class="size-3"
                                                        aria-hidden="true"
                                                    />Copied{:else}<Copy
                                                        class="size-3"
                                                        aria-hidden="true"
                                                    />Copy{/if}
                                            </Button>
                                        </div>
                                        <pre
                                            class="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-xs leading-5 wrap-anywhere">{log.message}</pre>
                                    </div>
                                {/if}
                            </details>
                        {/if}
                    </div>
                {/if}
            {/each}
        </div>
    {/if}
</div>

<style>
    .log-row {
        display: grid;
        grid-template-columns: var(--log-time) 7ch minmax(0, 1fr);
        column-gap: 0.5rem;
    }
    .has-source .log-message {
        grid-column: 1 / -1;
    }
    .nowrap .log-message {
        white-space: pre;
    }
    summary::-webkit-details-marker {
        display: none;
    }
    @media (max-width: 767px) {
        .log-placeholder:nth-child(n + 9) {
            display: none;
        }
    }
    @media (min-width: 768px) {
        .has-source .log-row {
            grid-template-columns: var(--log-time) 7ch 22ch minmax(
                    0,
                    1fr
                );
        }
        .has-source .log-message {
            grid-column: auto;
        }
    }
</style>
