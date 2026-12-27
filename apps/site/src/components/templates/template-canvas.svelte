<script lang="ts">
    import FileCog from "$lib/lunicons/FileGearIcon.svelte";
    import HardDrive from "$lib/lunicons/HardDriveIcon.svelte";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import ChartLine from "$lib/lunicons/LineChartIcon.svelte";
    import CircleCheck from "$lib/lunicons/CheckCircleIcon.svelte";
    import Box from "$lib/lunicons/CubeIcon.svelte";
    import Folder from "$lib/lunicons/FolderIcon.svelte";
    import Stack from "$lib/lunicons/LayersIcon.svelte";
    import type {
        CanvasCard,
        TemplateCanvas,
    } from "@/lib/template-parts";

    // The app's canvas, standing still: the markup and sizes of its card-node.svelte and
    // stack-node.svelte (apps/web/src/lib/components/canvas/nodes).

    let {
        canvas,
        selected,
        onselect,
    }: {
        canvas: TemplateCanvas;
        /** The part whose card is outlined, once one was picked. */
        selected: number | undefined;
        onselect: (part: number) => void;
    } = $props();

    const cardHeight = 144;

    const trayHeight = 72;

    const trayOverlap = 24;

    const interactive = $derived(
        canvas.cards.some((card) => card.part > 0),
    );

    const trayIcons = {
        replicas: Stack,
        volume: HardDrive,
        bind: Folder,
        config: FileCog,
        metrics: ChartLine,
    };

    const id = $props.id();
</script>

{#snippet card({
    name,
    icon,
    domain,
    trays,
    part,
    framed,
}: CanvasCard & { framed: boolean })}
    {@const active = part === selected && !framed}
    <Frame
        class={[
            "absolute inset-x-0 top-0 border bg-card text-left transition-colors dark:bg-[color:color-mix(in_oklab,var(--color-background)_85%,var(--color-neutral-900))]",
            trays.length > 0 &&
                !active &&
                "rounded-b-none border-b-0 pb-[5px]",
            active
                ? "border-primary"
                : "border-foreground/14 group-hover/node:border-foreground/24",
        ]
            .filter(Boolean)
            .join(" ")}
        style="height: {cardHeight}px; z-index: {trays.length + 1}"
    >
        <FramePanel class="flex flex-1 flex-col justify-between">
            <div class="flex min-w-0 items-start gap-3">
                {#if icon}
                    <img
                        src={icon}
                        alt=""
                        class="size-6 shrink-0 object-contain"
                    />
                {:else}
                    <Box
                        class="size-6 shrink-0"
                        stroke-width={1.5}
                        aria-hidden="true"
                    />
                {/if}
                <div class="flex min-w-0 flex-col">
                    <p class="truncate text-base font-semibold">
                        {name}
                    </p>
                    {#if domain}
                        <p
                            class="truncate text-sm text-muted-foreground"
                        >
                            {domain}
                        </p>
                    {/if}
                </div>
            </div>
            <span
                class="grid min-w-0 grid-cols-[24px_1fr] items-center gap-3 text-sm"
            >
                <CircleCheck
                    class="size-4 text-success-foreground"
                    aria-hidden="true"
                />
                <span class="truncate text-muted-foreground">
                    Just deployed
                </span>
            </span>
        </FramePanel>
    </Frame>
    {#each trays as { kind, name }, index (`${kind}:${name}`)}
        {@const Icon = trayIcons[kind]}
        <div
            class="absolute inset-x-0 flex flex-col rounded-2xl border border-foreground/14 bg-card text-left dark:bg-[color:color-mix(in_oklab,var(--color-background)_85%,var(--color-neutral-900))]"
            style:top="{cardHeight -
                trayOverlap +
                index * (trayHeight - trayOverlap)}px"
            style:height="{trayHeight}px"
            style:z-index={trays.length - index}
            style:padding-top="{index === 0
                ? trayOverlap - 8
                : trayOverlap}px"
        >
            <span
                class="grid flex-1 grid-cols-[24px_1fr] items-center gap-3 px-6 text-sm text-muted-foreground"
            >
                <Icon class="size-4" aria-hidden="true" />
                <span class="truncate">{name}</span>
            </span>
        </div>
    {/each}
{/snippet}

<!-- Smaller on a phone, where a wide canvas scrolls sideways. -->
<div
    class="overflow-x-auto rounded-2xl border bg-[radial-gradient(color-mix(in_srgb,var(--foreground)_22%,transparent)_0.7px,transparent_1px)] bg-size-[24px_24px]"
>
    <div
        class={[
            "relative isolate mx-auto my-12 box-content px-6",
            interactive && "max-sm:my-6 max-sm:[zoom:0.65]",
        ]}
        style:width="{canvas.width}px"
        style:height="{canvas.height}px"
    >
        <div class="relative size-full">
            <svg
                class="pointer-events-none absolute inset-0 size-full overflow-visible"
                aria-hidden="true"
            >
                <defs>
                    <marker
                        {id}
                        markerWidth="24"
                        markerHeight="24"
                        viewBox="-10 -10 20 20"
                        orient="auto"
                        refX="0"
                        refY="0"
                    >
                        <polyline
                            points="-5,-4 0,0 -5,4 -5,-4"
                            fill="context-stroke"
                            stroke="context-stroke"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </marker>
                </defs>
                {#each canvas.edges as { path, parts } (path)}
                    <path
                        d={path}
                        fill="none"
                        stroke-dasharray="5 5"
                        marker-end="url(#{id})"
                        class={selected !== undefined &&
                        parts.includes(selected)
                            ? "stroke-foreground"
                            : "stroke-muted-foreground/80"}
                    />
                {/each}
            </svg>
            {#each canvas.cards as node (`${node.part}:${node.frame}:${node.name}`)}
                {@const framed = canvas.cards.some(
                    (other) =>
                        other.frame && other.part === node.part,
                )}
                <!-- A frame's cards belong to one part, so the frame is the button for all of them. -->
                <svelte:element
                    this={interactive && (node.frame || !framed)
                        ? "button"
                        : "div"}
                    type={interactive && (node.frame || !framed)
                        ? "button"
                        : undefined}
                    aria-pressed={interactive &&
                    (node.frame || !framed)
                        ? node.part === selected
                        : undefined}
                    onclick={interactive
                        ? () => onselect(node.part)
                        : undefined}
                    role={interactive && (node.frame || !framed)
                        ? "button"
                        : undefined}
                    class={[
                        "group/node absolute block rounded-2xl text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        interactive && "cursor-pointer",
                    ]}
                    style:left="{node.x}px"
                    style:top="{node.y}px"
                    style:width="{node.width}px"
                    style:height="{node.height}px"
                >
                    {#if node.frame}
                        <span
                            class={[
                                "block size-full rounded-xl border bg-muted-foreground/5 px-6 pt-3 transition-colors",
                                node.part === selected
                                    ? "border-primary"
                                    : "border-foreground/14 hover:border-foreground/24",
                            ]}
                        >
                            <span
                                class="flex h-[26px] min-w-0 items-center gap-3"
                            >
                                <img
                                    src={node.icon}
                                    alt=""
                                    class="size-5 shrink-0 object-contain"
                                />
                                <span
                                    class="min-w-0 truncate text-base font-semibold"
                                >
                                    {node.name}
                                </span>
                            </span>
                        </span>
                    {:else}
                        {@render card({ ...node, framed })}
                    {/if}
                </svelte:element>
            {/each}
        </div>
    </div>
</div>
