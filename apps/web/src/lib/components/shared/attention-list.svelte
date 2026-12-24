<!-- What's wrong with something, each with the way to it. Nothing wrong draws nothing. -->
<script lang="ts" module>
    export type AttentionItem = {
        level: "error" | "warning" | "info";
        title: string;
        detail?: string;
        action?: { label: string; href: string };
    };
</script>

<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import Info from "phosphor-svelte/lib/InfoIcon";
    import Warning from "phosphor-svelte/lib/WarningCircleIcon";

    let { items }: { items: AttentionItem[] } = $props();

    const colors = {
        error: "text-destructive-foreground",
        warning: "text-warning-foreground",
        info: "text-info-foreground",
    };
</script>

{#if items.length}
    <Frame class="min-w-0">
        <FramePanel class="p-0">
            <ul class="divide-y text-sm" aria-label="Needs attention">
                {#each items as { level, title, detail, action }, index (index)}
                    {@const Icon = level === "info" ? Info : Warning}
                    <li
                        class="flex min-h-11 items-center gap-3 px-3.5 py-2"
                    >
                        <Icon
                            class={["size-4 shrink-0", colors[level]]}
                            aria-hidden="true"
                        />
                        <span
                            class="flex min-w-0 flex-1 flex-wrap gap-x-3"
                        >
                            <span class="font-medium wrap-anywhere">
                                {title}
                            </span>
                            {#if detail}
                                <span
                                    class="line-clamp-2 text-muted-foreground wrap-anywhere"
                                    title={detail}
                                >
                                    {detail}
                                </span>
                            {/if}
                        </span>
                        {#if action}
                            <Button
                                size="xs"
                                variant="outline"
                                href={action.href}
                            >
                                {action.label}
                            </Button>
                        {/if}
                    </li>
                {/each}
            </ul>
        </FramePanel>
    </Frame>
{/if}
