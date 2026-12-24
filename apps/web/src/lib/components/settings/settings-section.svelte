<!-- One framed list or card of the settings: its title, what it holds, and what can be done with it. -->
<script lang="ts">
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Empty,
        EmptyHeader,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import type { Snippet } from "svelte";

    let {
        title,
        count,
        error,
        loading = false,
        loadingRows = 2,
        empty,
        actions,
        children,
    }: {
        title: string;
        count?: number;
        error?: string;
        loading?: boolean;
        loadingRows?: number;
        /** What to say instead of the list when it has nothing in it. */
        empty?: string | false;
        actions?: Snippet;
        children: Snippet;
    } = $props();

    const headingId = $props.id();
</script>

<section aria-labelledby={headingId} class="min-w-0">
    <!-- Tables have little room on a phone and beside the rail, so their cells are tighter there. -->
    <Frame class="@container h-full @max-5xl:[&_:is(td,th)]:px-3">
        <FrameHeader
            class="min-h-12 flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2 px-2.5 py-2.5"
        >
            <FrameTitle class="flex items-center gap-2 leading-6">
                <h2 id={headingId}>{title}</h2>
                {#if count}
                    <Badge variant="secondary">{count}</Badge>
                {/if}
            </FrameTitle>
            {#if actions}
                <div class="flex flex-wrap items-center gap-2">
                    {@render actions()}
                </div>
            {/if}
        </FrameHeader>
        {#if error}
            <Alert variant="error" class="mb-1">
                <AlertDescription>{error}</AlertDescription>
            </Alert>
        {/if}
        {#if loading}
            <FramePanel class="p-0">
                <Skeleton
                    loading
                    label="Loading {title.toLowerCase()}"
                    count={loadingRows}
                >
                    <p class="flex h-14 items-center px-3.5 text-sm">
                        Something in this list
                    </p>
                </Skeleton>
            </FramePanel>
        {:else if empty}
            <FramePanel>
                <Empty class="p-4 md:py-4">
                    <EmptyHeader>
                        <EmptyTitle class="text-sm">
                            {empty}
                        </EmptyTitle>
                    </EmptyHeader>
                </Empty>
            </FramePanel>
        {:else}
            {@render children()}
        {/if}
    </Frame>
</section>
