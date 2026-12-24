<!-- How Clowder reaches an Uncloud cluster. -->
<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { formatDate } from "$lib/format";

    let {
        sidecarUrl,
        through,
        createdAt,
        reachable,
        onedit,
    }: {
        sidecarUrl: string | null;
        /** The machine its sidecar runs on, while it answers. */
        through: string | undefined;
        createdAt: Date;
        reachable: boolean;
        /** Left out for members, who can't change it. */
        onedit?: () => void;
    } = $props();

    const rows = $derived([
        { label: "Sidecar", value: sidecarUrl, mono: true },
        { label: "Through", value: through },
        { label: "Added", value: formatDate(createdAt) },
    ]);
</script>

<Frame class="min-w-0">
    <FrameHeader
        class="flex-row items-center justify-between gap-2 px-2.5 py-3"
    >
        <div class="flex min-w-0 items-center gap-2">
            <FrameTitle>Connection</FrameTitle>
            <Badge variant={reachable ? "success" : "error"}>
                {reachable ? "Connected" : "Unreachable"}
            </Badge>
        </div>
        {#if onedit}
            <Button variant="outline" size="sm" onclick={onedit}>
                Edit sidecar
            </Button>
        {/if}
    </FrameHeader>
    <FramePanel class="flex-1 p-0">
        <dl class="divide-y text-sm">
            {#each rows as { label, value, mono } (label)}
                {#if value}
                    <div
                        class="flex h-11 items-center justify-between gap-4 px-4"
                    >
                        <dt class="shrink-0 text-muted-foreground">
                            {label}
                        </dt>
                        <dd
                            class={[
                                "min-w-0 truncate",
                                mono && "font-mono text-[13px]",
                            ]}
                            title={value}
                        >
                            {value}
                        </dd>
                    </div>
                {/if}
            {/each}
        </dl>
    </FramePanel>
</Frame>
