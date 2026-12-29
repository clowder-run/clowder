<script lang="ts">
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuSeparator,
        MenuSub,
        MenuSubPopup,
        MenuSubTrigger,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { cn } from "$lib/utils";
    import Box from "$lib/lunicons/CubeIcon.svelte";
    import EllipsisVertical from "$lib/lunicons/MoreVerticalIcon.svelte";
    import Group from "$lib/lunicons/GroupIcon.svelte";
    import Trash from "$lib/lunicons/TrashIcon.svelte";
    import type { Node, NodeProps } from "@xyflow/svelte";
    import { orpc } from "$lib/api/orpc";
    import { containerInfo } from "$lib/resources/container-info";
    import { createQuery } from "@tanstack/svelte-query";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import { getCanvasActions, getCanvasCluster } from "../context";
    import { frameContainers, type GroupData } from "../graph";
    import NodeHandles from "./node-handles.svelte";

    let { id, data, selected }: NodeProps<Node<GroupData, "stack">> =
        $props();

    const actions = getCanvasActions();

    const cluster = getCanvasCluster();

    // Same project-wide query as the cards, so a collapsed group adds no polling.
    const containersQuery = createQuery(() =>
        orpc.resources.getProjectContainers.queryOptions({
            input: {
                clusterId: cluster.id,
                projectId: data.projectId,
                environmentId: data.environmentId,
            },
            enabled: cluster.id.length > 0,
            refetchInterval: 30_000,
        }),
    );

    const counted = $derived(
        frameContainers(data, containersQuery.data),
    );

    // A resource or service is online while one of its containers runs and is not unhealthy.
    const online = $derived(
        counted.filter((containers) =>
            containers.some(({ container }) => {
                const info = containerInfo(container);

                return (
                    info.status === "running" &&
                    info.health !== "unhealthy"
                );
            }),
        ).length,
    );

    const allOnline = $derived(
        online > 0 && online === counted.length,
    );

    // The menus' Rename sets `?edit=rename:<id>`, which turns the frame's name into an input.
    const edit = useQueryState(
        "edit",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const renaming = $derived(edit.current === `rename:${id}`);

    // Shown until the rename is saved and refetched, so the old name doesn't flash back.
    let saving = $state<string | null>(null);

    function commit(input: HTMLInputElement) {
        // Enter, then the blur of the input it unmounts: only the first saves.
        if (!renaming) return;

        const name = input.value.trim();

        void edit.set(null);

        if (!name || name === data.name) return;

        saving = name;
        void actions.rename(id, name).finally(() => (saving = null));
    }
</script>

<!-- Svelte Flow cancels mousedown on the pane, so the input never blurs; any press outside it saves. -->
<svelte:window
    onpointerdowncapture={(event) => {
        if (!renaming) return;

        const input = document.querySelector<HTMLInputElement>(
            `input[data-rename-frame="${id}"]`,
        );

        if (input && event.target !== input) commit(input);
    }}
/>

<NodeHandles />

{#snippet icon(size: string)}
    {#if data.icon}
        <img
            src={data.icon}
            alt=""
            aria-hidden="true"
            class={cn(size, "shrink-0 object-contain")}
        />
    {:else}
        <Group class={cn(size, "shrink-0")} aria-hidden="true" />
    {/if}
{/snippet}

{#snippet title()}
    {#if renaming}
        <input
            value={data.name}
            aria-label={data.group ? "Group name" : "Resource name"}
            maxlength={100}
            data-rename-frame={id}
            {@attach (input) => {
                // After the menu that opened it hands focus back to its trigger.
                requestAnimationFrame(() => {
                    input.focus();
                    input.select();
                });
            }}
            class="nodrag nopan min-w-0 flex-1 rounded-sm bg-transparent text-base font-semibold ring-1 ring-ring outline-none"
            onblur={(event) => commit(event.currentTarget)}
            onkeydown={(event) => {
                // Kept from the canvas, whose Escape closes the panel.
                event.stopPropagation();
                if (event.key === "Enter")
                    commit(event.currentTarget);
                if (event.key === "Escape") void edit.set(null);
            }}
        />
    {:else}
        <p
            class="min-w-0 flex-1 truncate text-base font-semibold"
            title={saving ?? data.name}
            data-renamable=""
            ondblclick={(event) => {
                // Keeps Svelte Flow from zooming in on the double-click.
                event.stopPropagation();
                void edit.set(`rename:${id}`);
            }}
        >
            {saving ?? data.name}
        </p>
    {/if}
{/snippet}

<!-- Railway's group ⋮ menu, minus Colour and nesting. -->
{#snippet menu()}
    <Menu>
        <MenuTrigger
            class={cn(
                // Right-click opens the same menu, so the dots only show on a hovered or selected frame; -mr pulls the narrow glyph to the edge.
                "nodrag nopan -mr-1.5 flex size-[26px] shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition hover:text-foreground focus-visible:opacity-100 group-hover/frame:opacity-100 data-popup-open:opacity-100",
                selected && "opacity-100",
            )}
            aria-label="{data.name} options"
            onpointerdown={(event: PointerEvent) =>
                event.stopPropagation()}
            onclick={(event: MouseEvent) => event.stopPropagation()}
        >
            <EllipsisVertical
                class="size-[18px]"
                aria-hidden="true"
            />
        </MenuTrigger>
        <MenuPopup align="end" class="min-w-52">
            {#if data.group}
                <MenuItem onclick={() => actions.edit("rename", id)}>
                    Rename
                </MenuItem>
                <MenuSub>
                    <MenuSubTrigger>Update icon</MenuSubTrigger>
                    <MenuSubPopup>
                        <MenuItem
                            onclick={() =>
                                actions.edit("icon-upload", id)}
                        >
                            Upload image
                        </MenuItem>
                        <MenuItem
                            onclick={() =>
                                actions.edit("icon-link", id)}
                        >
                            Use a link
                        </MenuItem>
                    </MenuSubPopup>
                </MenuSub>
            {:else}
                <!-- A resource's own frame: its id is the resource id, so this renames the resource. -->
                <MenuItem onclick={() => actions.edit("rename", id)}>
                    Rename
                </MenuItem>
                <!-- A resource's own frame: grouping it swaps this frame for the group's. -->
                <MenuItem
                    onclick={() => actions.edit("new-group", id)}
                >
                    New group
                </MenuItem>
                <!-- Railway's "ungroup": a service moves out into a resource of its own. Kubernetes manifests have no Compose services. -->
                {#if !cluster.kubernetes}
                    <MenuItem
                        onclick={() =>
                            actions.edit("move-service", id)}
                    >
                        Move service…
                    </MenuItem>
                {/if}
            {/if}
            <MenuItem onclick={() => actions.toggleCollapsed(id)}>
                {data.collapsed ? "Show contents" : "Hide contents"}
            </MenuItem>
            {#if data.group}
                <MenuItem
                    onclick={() => actions.edit("duplicate", id)}
                >
                    Duplicate…
                </MenuItem>
                <MenuItem onclick={() => actions.edit("move", id)}>
                    Move to project…
                </MenuItem>
                <MenuItem onclick={() => actions.edit("copy", id)}>
                    Copy to project…
                </MenuItem>
                <!-- The frame goes, its resources stay on the canvas ungrouped. -->
                <MenuSeparator />
                <MenuItem
                    variant="destructive"
                    onclick={() => actions.edit("delete-group", id)}
                >
                    <Trash aria-hidden="true" />
                    Delete group
                </MenuItem>
            {/if}
        </MenuPopup>
    </Menu>
{/snippet}

{#if data.collapsed}
    <!-- Railway's collapsed group: 288×264, its resources' icons in an inset box, a status line. -->
    <div
        class={cn(
            "group/frame flex size-full cursor-pointer flex-col justify-between rounded-xl border bg-card px-6 py-3 transition-colors",
            data.dropTarget
                ? "border-foreground/40"
                : selected
                  ? "border-primary"
                  : "border-foreground/14 hover:border-foreground/24",
        )}
    >
        <header class="flex h-[26px] min-w-0 items-center gap-3">
            {@render icon("size-6")}
            {@render title()}
            {@render menu()}
        </header>
        <div
            class="my-3 flex flex-1 items-center justify-center rounded-lg border border-foreground/14 bg-foreground/[0.03] p-0.5"
        >
            <div
                class="flex flex-wrap items-center justify-center gap-2"
            >
                {#each data.resources as resource (resource.id)}
                    <span
                        class="flex size-10 items-center justify-center rounded-lg border border-white/10 bg-muted"
                        title={resource.name}
                    >
                        {#if resource.icon}
                            <img
                                src={resource.icon}
                                alt=""
                                aria-hidden="true"
                                class="size-[19px] object-contain"
                            />
                        {:else}
                            <Box
                                class="size-[19px]"
                                aria-hidden="true"
                            />
                        {/if}
                    </span>
                {/each}
            </div>
        </div>
        <p
            class={cn(
                "flex items-center gap-2 text-sm",
                allOnline
                    ? "text-success-foreground"
                    : "text-muted-foreground",
            )}
        >
            {#if allOnline}
                <svg
                    class="size-4"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                >
                    <circle cx="8" cy="8" r="3" fill="currentColor" />
                </svg>
            {/if}
            {online}/{counted.length}
            {data.group ? "resources" : "services"} online
        </p>
    </div>
{:else}
    <!-- Railway's default group: a faint grey wash, the card border colour, header 12px from the top. -->
    <div
        class={cn(
            "group/frame size-full cursor-pointer rounded-xl border bg-muted-foreground/5 px-6 pt-3 transition-colors",
            // Railway lightens a frame while a card from elsewhere hovers it.
            data.dropTarget
                ? "border-foreground/40 bg-muted-foreground/12"
                : selected
                  ? "border-primary"
                  : "border-foreground/14 hover:border-foreground/24",
        )}
    >
        <header class="flex h-[26px] min-w-0 items-center gap-3">
            {@render icon("size-5")}
            {@render title()}
            {@render menu()}
        </header>
    </div>
{/if}
