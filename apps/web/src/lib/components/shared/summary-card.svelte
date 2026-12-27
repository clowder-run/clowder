<!-- Something at a glance: a label and a value per row, some of them the way to where it's managed. -->
<script lang="ts" module>
    import type { BadgeVariants } from "$lib/components/ui/badge/badgeVariants";

    export type SummaryRow = {
        label: string;
        /** Shown as a badge when it has a variant, else as text. Undefined while it loads. */
        value?: string;
        variant?: BadgeVariants["variant"];
        mono?: boolean;
        href?: string;
        /** What can be done with it, beside the value. */
        action?: {
            label: string;
            loading?: boolean;
            run: () => void;
        };
    };
</script>

<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import CaretRight from "$lib/lunicons/ChevronRightIcon.svelte";
    import type { Snippet } from "svelte";

    let {
        title,
        rows,
        actions,
    }: { title: string; rows: SummaryRow[]; actions?: Snippet } =
        $props();
</script>

<Frame class="min-w-0">
    <FrameHeader
        class="flex-row items-center justify-between gap-2 px-2.5 py-2.5"
    >
        <FrameTitle class="leading-6">{title}</FrameTitle>
        {@render actions?.()}
    </FrameHeader>
    <FramePanel class="overflow-hidden p-0">
        <ul class="divide-y text-sm">
            <!-- By position: a label may tell the time, and a new row would take the focus off its button. -->
            {#each rows as { label, value, variant, mono, href, action }, index (index)}
                <li>
                    <svelte:element
                        this={href ? "a" : "div"}
                        {href}
                        class={[
                            "flex h-11 items-center justify-between gap-3 px-3.5",
                            href &&
                                "outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                        ]}
                    >
                        <span class="shrink-0 text-muted-foreground">
                            {label}
                        </span>
                        <span class="flex min-w-0 items-center gap-2">
                            {#if value !== undefined || !action}
                                <Skeleton
                                    loading={value === undefined}
                                    label="Loading {label.toLowerCase()}"
                                    class="min-w-0"
                                >
                                    {#if variant}
                                        <Badge {variant}>
                                            {value}
                                        </Badge>
                                    {:else}
                                        <span
                                            class={[
                                                "block truncate",
                                                mono &&
                                                    "font-mono text-[13px]",
                                            ]}
                                            title={value}
                                        >
                                            {value ?? "Loading"}
                                        </span>
                                    {/if}
                                </Skeleton>
                            {/if}
                            {#if action}
                                <Button
                                    size="xs"
                                    variant="outline"
                                    loading={action.loading}
                                    aria-label="{action.label}: {label}"
                                    onclick={action.run}
                                >
                                    {action.label}
                                </Button>
                            {/if}
                            {#if href}
                                <CaretRight
                                    class="size-3.5 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                />
                            {/if}
                        </span>
                    </svelte:element>
                </li>
            {/each}
        </ul>
    </FramePanel>
</Frame>
