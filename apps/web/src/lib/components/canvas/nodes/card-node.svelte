<script lang="ts">
    import BucketIcon from "$lib/components/shared/bucket-icon.svelte";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import { cn } from "$lib/utils";
    import Box from "phosphor-svelte/lib/CubeIcon";
    import ChartLine from "phosphor-svelte/lib/ChartLineIcon";
    import Folder from "phosphor-svelte/lib/FolderIcon";
    import FileCog from "$lib/components/shared/file-gear-icon.svelte";
    import HardDrive from "$lib/components/shared/hard-drive-icon.svelte";
    import type { Node, NodeProps } from "@xyflow/svelte";
    import {
        Tooltip,
        TooltipPopup,
        TooltipTrigger,
    } from "$lib/components/ui/tooltip";
    import { orpc } from "$lib/api/orpc";
    import { replicaHealth } from "$lib/resources/container-info";
    import { createQuery } from "@tanstack/svelte-query";
    import { getCanvasActions, getCanvasCluster } from "../context";
    import {
        CARD_HEIGHT,
        cardTrays,
        VOLUME_OVERLAP,
        VOLUME_TRAY,
        type CardData,
    } from "../graph";
    import NodeHandles from "./node-handles.svelte";
    import ResourceStatus from "./resource-status.svelte";

    let { id, data, selected }: NodeProps<Node<CardData, "card">> =
        $props();

    const { resource, service, shared, volume, config } =
        $derived(data);

    // Volume trays first, then config trays, then the database's metrics, one stack under the card.
    const trays = $derived(cardTrays(service));

    const actions = getCanvasActions();

    const cluster = getCanvasCluster();

    // Same project-wide query as the status line, so the dots add no polling.
    const containersQuery = createQuery(() =>
        orpc.resources.getProjectContainers.queryOptions({
            input: {
                clusterId: cluster.id,
                projectId: resource.projectId,
            },
            enabled: cluster.id.length > 0 && service !== undefined,
            refetchInterval: 30_000,
        }),
    );

    const replicas = $derived(
        replicaHealth(
            (containersQuery.data?.[resource.id] ?? []).filter(
                (entry) => entry.service === service?.name,
            ),
        ),
    );

    // Until something runs, the dots show the replicas Compose or the manifest asks for, in grey.
    const dots = $derived(
        replicas.length > 0
            ? replicas
            : Array.from({ length: service?.replicas ?? 0 }, () => ({
                  name: "",
                  state: "not deployed",
                  tone: "muted" as const,
              })),
    );

    const toneClass = {
        error: "bg-destructive-foreground",
        warning: "bg-warning-foreground",
        success: "bg-success-foreground",
        muted: "bg-muted-foreground",
    };

    // Railway shows one domain under the name; the rest are on the ingress page.
    const domain = $derived(service?.domains[0]);

    // The name being typed after a double-click; null when not editing.
    let draft = $state<string | null>(null);

    // Shown until the rename is saved and refetched, so the old name doesn't flash back.
    let saving = $state<string | null>(null);

    // A card of one of several services is named after it; renaming it would rename the resource.
    const title = $derived(
        shared && service ? service.name : (saving ?? resource.name),
    );

    const frameClass = $derived(
        cn(
            "border bg-card dark:bg-[color:color-mix(in_oklab,var(--color-background)_85%,var(--color-neutral-900))] transition-colors",
            // Selecting a card outlines only the card, so it closes its bottom edge over the trays. The padding replaces the missing border, so the content doesn't shift.
            trays.length > 0 &&
                !selected &&
                "border-b-0 rounded-b-none pb-[5px]",
            selected
                ? "border-primary"
                : "border-foreground/14 hover:border-foreground/24",
        ),
    );

    function commit() {
        const name = draft?.trim();

        draft = null;

        if (!name) return;

        saving = name;
        void actions
            .rename(resource.id, name)
            .finally(() => (saving = null));
    }
</script>

<!-- Svelte Flow cancels mousedown on the pane, so the input never blurs; any press outside it saves. -->
<svelte:window
    onpointerdowncapture={(event) => {
        if (
            draft !== null &&
            !(
                event.target instanceof HTMLInputElement &&
                event.target.dataset.rename !== undefined
            )
        )
            commit();
    }}
/>

<NodeHandles />

<div class="group/card relative size-full cursor-pointer">
    {#if config}
        <!-- A config with no service: kept until it is deleted, like a volume. -->
        <Frame class={cn("absolute inset-0", frameClass)}>
            <FramePanel class="flex flex-1 flex-col justify-between">
                <div class="flex min-w-0 items-center gap-3">
                    <FileCog
                        class="size-6 shrink-0"
                        weight="regular"
                        aria-hidden="true"
                    />
                    <p
                        class="truncate text-base font-semibold"
                        title={config.name}
                    >
                        {config.name}
                    </p>
                </div>
                <p class="truncate text-sm text-muted-foreground">
                    Not mounted by any service
                </p>
            </FramePanel>
        </Frame>
    {:else if volume}
        <!-- A volume with no service: kept until it is deleted, so its data stays reachable. -->
        <Frame class={cn("absolute inset-0", frameClass)}>
            <FramePanel class="flex flex-1 flex-col justify-between">
                <div class="flex min-w-0 items-center gap-3">
                    <HardDrive
                        class="size-6 shrink-0"
                        weight="regular"
                        aria-hidden="true"
                    />
                    <p
                        class="truncate text-base font-semibold"
                        title={volume.name}
                    >
                        {volume.name}
                    </p>
                </div>
                <p class="truncate text-sm text-muted-foreground">
                    Not mounted by any service
                </p>
            </FramePanel>
        </Frame>
    {:else}
        <!-- Railway's service card: 288×144, name on top and status pinned to the bottom. -->
        <Frame
            class={cn("absolute inset-x-0 top-0", frameClass)}
            style="height: {CARD_HEIGHT}px; z-index: {trays.length +
                1}"
        >
            <FramePanel class="flex flex-1 flex-col justify-between">
                {#if service?.isNew}
                    <!-- Railway's staged badge: in the draft, not deployed yet. -->
                    <span
                        class="absolute top-2.5 right-2.5 rounded-sm bg-success/24 px-1.5 py-0.5 text-[10px] font-semibold text-success-foreground"
                    >
                        New
                    </span>
                {/if}
                <!-- Railway's header: 24px icon, then the name with the public domain beneath it. -->
                <div class="flex min-w-0 items-start gap-3">
                    {#if data.icon}
                        <img
                            src={data.icon}
                            alt=""
                            aria-hidden="true"
                            class="size-6 shrink-0 object-contain"
                        />
                    {:else if resource.type === "bucket"}
                        <BucketIcon
                            class="size-6 shrink-0"
                            aria-hidden="true"
                        />
                    {:else}
                        <Box
                            class="size-6 shrink-0"
                            weight="regular"
                            aria-hidden="true"
                        />
                    {/if}
                    <div class="flex min-w-0 flex-col">
                        {#if draft !== null}
                            <input
                                bind:value={draft}
                                data-rename
                                aria-label="Resource name"
                                maxlength={100}
                                {@attach (input) => {
                                    // Svelte Flow keeps focus on the node, which would take the arrow keys; autofocus loses to it.
                                    input.focus();
                                    input.select();
                                }}
                                class="nodrag nopan w-full min-w-0 rounded-sm bg-transparent text-base font-semibold ring-1 ring-ring outline-none"
                                onblur={commit}
                                onkeydown={(event) => {
                                    // Kept from the canvas, whose Escape closes the panel.
                                    event.stopPropagation();
                                    if (event.key === "Enter")
                                        commit();
                                    if (event.key === "Escape")
                                        draft = null;
                                }}
                            />
                        {:else}
                            <p
                                class="truncate text-base font-semibold"
                                {title}
                                data-renamable={shared
                                    ? undefined
                                    : ""}
                                ondblclick={(event) => {
                                    // Keeps Svelte Flow from zooming in on the double-click.
                                    event.stopPropagation();
                                    if (!shared)
                                        draft = resource.name;
                                }}
                            >
                                {title}
                            </p>
                        {/if}
                        {#if domain}
                            <p
                                class="truncate text-sm text-muted-foreground"
                                title={domain}
                            >
                                {domain}
                            </p>
                        {/if}
                    </div>
                </div>
                {#if actions.isPendingDelete(resource.id)}
                    <p
                        class="truncate text-sm text-destructive-foreground"
                    >
                        Will be deleted
                    </p>
                {:else if data.parseError}
                    <p
                        class="truncate text-sm text-destructive-foreground"
                    >
                        Compose spec can't be read
                    </p>
                {:else}
                    <div class="flex min-w-0 items-center gap-3">
                        <!-- A stack deploys as one unit, so every service shares the resource's status. -->
                        <div class="min-w-0 flex-1">
                            <ResourceStatus
                                {resource}
                                draftOnly={data.draftOnly}
                            />
                        </div>
                        {#if dots.length > 1}
                            <Tooltip>
                                <TooltipTrigger
                                    class="flex shrink-0 cursor-default items-center gap-1 text-xs text-muted-foreground tabular-nums"
                                    aria-label="{dots.length} replicas"
                                >
                                    {#each dots.slice(0, 5) as dot, index (index)}
                                        <span
                                            class={cn(
                                                "size-1.5 rounded-full",
                                                toneClass[dot.tone],
                                            )}
                                        ></span>
                                    {/each}
                                    {#if dots.length > 5}
                                        <span class="ml-0.5">
                                            +{dots.length - 5}
                                        </span>
                                    {/if}
                                </TooltipTrigger>
                                <TooltipPopup
                                    class="flex flex-col gap-1"
                                >
                                    {#if replicas.length}
                                        {#each replicas as replica, index (index)}
                                            <span
                                                class="flex items-center gap-2"
                                            >
                                                <span
                                                    class={cn(
                                                        "size-1.5 shrink-0 rounded-full",
                                                        toneClass[
                                                            replica
                                                                .tone
                                                        ],
                                                    )}
                                                ></span>
                                                <span
                                                    class="truncate"
                                                >
                                                    {replica.name}
                                                </span>
                                                <span
                                                    class="ml-auto pl-3 text-muted-foreground"
                                                >
                                                    {replica.state}
                                                </span>
                                            </span>
                                        {/each}
                                    {:else}
                                        {dots.length} replicas, not deployed
                                    {/if}
                                </TooltipPopup>
                            </Tooltip>
                        {/if}
                    </div>
                {/if}
            </FramePanel>
        </Frame>

        <!-- One tray per volume, config and exporter, each tucked 24px under the one above it. -->
        {#each trays as { kind, name }, index (`${kind}:${name}`)}
            <button
                type="button"
                class="group/volume absolute inset-x-0 flex cursor-pointer flex-col rounded-2xl border border-foreground/14 bg-card text-left transition-colors hover:border-foreground/24 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:bg-[color:color-mix(in_oklab,var(--color-background)_85%,var(--color-neutral-900))]"
                style:top="{CARD_HEIGHT -
                    VOLUME_OVERLAP +
                    index * (VOLUME_TRAY - VOLUME_OVERLAP)}px"
                style:height="{VOLUME_TRAY}px"
                style:z-index={trays.length - index}
                style:padding-top="{index === 0
                    ? VOLUME_OVERLAP - 8
                    : VOLUME_OVERLAP}px"
                data-volume={kind === "volume" ? name : undefined}
                data-config={kind === "config" ? name : undefined}
                onclick={(event) => {
                    event.stopPropagation();
                    if (kind === "config")
                        actions.selectConfig(resource.id, name);
                    else if (kind === "metrics")
                        actions.selectTab(id, "metrics");
                    else if (kind === "bind")
                        actions.selectTab(id, "compose");
                    else actions.selectVolume(resource.id, name);
                }}
            >
                <span
                    class="grid flex-1 grid-cols-[24px_1fr] items-center gap-3 px-6 text-sm text-muted-foreground group-hover/volume:text-foreground"
                >
                    {#if kind === "config"}
                        <FileCog class="size-4" aria-hidden="true" />
                    {:else if kind === "metrics"}
                        <ChartLine
                            class="size-4"
                            aria-hidden="true"
                        />
                    {:else if kind === "bind"}
                        <Folder class="size-4" aria-hidden="true" />
                    {:else}
                        <HardDrive
                            class="size-4"
                            aria-hidden="true"
                        />
                    {/if}
                    <span class="truncate" title={name}>{name}</span>
                </span>
            </button>
        {/each}
    {/if}
</div>
