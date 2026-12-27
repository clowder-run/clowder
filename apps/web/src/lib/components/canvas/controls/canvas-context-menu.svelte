<script lang="ts" module>
    /** What was right-clicked: empty canvas, a group's frame, or a card. */
    export type MenuTarget =
        | { kind: "pane" }
        | { kind: "group"; groupId: string }
        | {
              kind: "node";
              nodeId: string;
              /** The group whose frame the card sits in. */
              groupId: string | undefined;
              /** How many Compose services the card's resource has. */
              services: number;
          };

    export type PanelTab =
        | "overview"
        | "deployments"
        | "variables"
        | "metrics"
        | "logs"
        | "settings";
</script>

<script lang="ts">
    import { page } from "$app/state";
    import {
        ContextMenu,
        ContextMenuCheckboxItem,
        ContextMenuGroup,
        ContextMenuGroupLabel,
        ContextMenuItem,
        ContextMenuLinkItem,
        ContextMenuPopup,
        ContextMenuSeparator,
        ContextMenuSub,
        ContextMenuSubPopup,
        ContextMenuSubTrigger,
        ContextMenuTrigger,
    } from "$lib/components/ui/context-menu";
    import ArrowRightLeft from "$lib/lunicons/ArrowLeftRightIcon.svelte";
    import Group from "$lib/lunicons/GroupIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import Ungroup from "$lib/lunicons/SelectionIcon.svelte";
    import ChartColumn from "$lib/lunicons/BarChartIcon.svelte";
    import Container from "$lib/lunicons/PackageIcon.svelte";
    import Copy from "$lib/lunicons/CopyIcon.svelte";
    import Cube from "$lib/lunicons/CubeIcon.svelte";
    import CopyPlus from "$lib/lunicons/Copy2Icon.svelte";
    import FolderInput from "$lib/lunicons/FolderPlusIcon.svelte";
    import Database from "$lib/lunicons/DatabaseIcon.svelte";
    import ExternalLink from "$lib/lunicons/ExternalLinkIcon.svelte";
    import GitBranch from "$lib/lunicons/BranchIcon.svelte";
    import FileCog from "$lib/lunicons/FileGearIcon.svelte";
    import BucketIcon from "$lib/lunicons/BucketIcon.svelte";
    import HardDrive from "$lib/lunicons/HardDriveIcon.svelte";
    import Layers from "$lib/lunicons/LayersIcon.svelte";
    import Play from "$lib/lunicons/PlayIcon.svelte";
    import RotateCw from "$lib/lunicons/RefreshIcon.svelte";
    import Square from "$lib/lunicons/StopIcon.svelte";
    import ScrollText from "$lib/lunicons/ScrollIcon.svelte";
    import Settings from "$lib/lunicons/SettingsIcon.svelte";
    import FileCode from "$lib/lunicons/FileCodeIcon.svelte";
    import SquareTerminal from "$lib/lunicons/TerminalIcon.svelte";
    import Braces from "$lib/lunicons/CodeBracesIcon.svelte";
    import Rocket from "$lib/lunicons/RocketIcon.svelte";
    import type { Snippet } from "svelte";
    import {
        parseAsBoolean,
        parseAsString,
        useQueryState,
    } from "nuqs-svelte";
    import type { AddPage } from "./add-palette.svelte";
    import { getCanvasActions, getCanvasCluster } from "../context";
    import { deploysFromSpec, parseNodeId } from "../graph";
    import Trash2 from "$lib/lunicons/TrashIcon.svelte";
    import Undo2 from "$lib/lunicons/UndoIcon.svelte";

    let {
        projectId,
        target,
        groups,
        canAdd,
        canAddVolume,
        children,
        onaddpage,
        onaddempty,
        onopen,
    }: {
        projectId: string;
        /** Set by the canvas' own context-menu handlers just before this menu opens. */
        target: MenuTarget | undefined;
        /** The project's groups, listed under a card's "Group ›". */
        groups: { id: string; name: string }[];
        /** False on internal projects, which take no new resources. */
        canAdd: boolean;
        /** Whether any service can take a volume or config. */
        canAddVolume: boolean;
        children: Snippet;
        onaddpage: (page: AddPage) => void;
        /** Creates an empty resource through the add palette, staying on the canvas. */
        onaddempty: () => void;
        onopen: (nodeId: string, tab: PanelTab) => void;
    } = $props();

    // Opens the add palette's sandbox dialog, which reads the same param.
    const addSandbox = useQueryState(
        "addSandbox",
        parseAsBoolean.withOptions({ shallow: true, scroll: false }),
    );

    // Scale opens the Deploy settings narrowed to Replicas, through the settings filter.
    const settingsFilter = useQueryState(
        "settingsFilter",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const resourceId = $derived(
        target?.kind === "node"
            ? parseNodeId(target.nodeId).resourceId
            : undefined,
    );

    const actions = getCanvasActions();

    const cluster = getCanvasCluster();

    // Kubernetes projects hold manifests: no Compose services to move, and metrics only with monitoring.
    const kubernetes = $derived(cluster.kubernetes);

    const observed = $derived(
        !kubernetes || Boolean(cluster.capabilities?.observability),
    );

    const configNodeId = $derived(
        target?.kind === "node" && target.nodeId.includes("#")
            ? target.nodeId
            : undefined,
    );

    // A volume no service mounts is a card of its own; it has no deployments, logs or settings.
    const volumeNodeId = $derived(
        target?.kind === "node" && target.nodeId.includes("/")
            ? target.nodeId
            : undefined,
    );

    const views: {
        tab: PanelTab;
        label: string;
        icon: typeof Rocket;
    }[] = [
        { tab: "deployments", label: "Latest deploy", icon: Rocket },
        { tab: "variables", label: "View Variables", icon: Braces },
        { tab: "metrics", label: "View Metrics", icon: ChartColumn },
        { tab: "logs", label: "View Logs", icon: ScrollText },
        { tab: "settings", label: "View Settings", icon: Settings },
    ];

    // An imported workload's panel: it never deploys, and has no variables, metrics or logs here.
    const importedViews: typeof views = [
        { tab: "overview", label: "View Overview", icon: Cube },
        { tab: "settings", label: "View Settings", icon: Settings },
    ];
</script>

<ContextMenu>
    <ContextMenuTrigger class="size-full">
        {@render children()}
    </ContextMenuTrigger>
    <ContextMenuPopup class="min-w-56">
        {#if configNodeId}
            {@const nodeId = configNodeId}
            {#if actions.isConfigMounted(nodeId)}
                <ContextMenuItem
                    onclick={() => actions.disconnectConfig(nodeId)}
                >
                    <FileCog aria-hidden="true" />
                    Disconnect config
                </ContextMenuItem>
                <ContextMenuSeparator />
            {/if}
            <ContextMenuItem
                onclick={() => onopen(nodeId, "settings")}
            >
                <Settings aria-hidden="true" />
                View Settings
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
                variant="destructive"
                onclick={() => actions.removeConfig(nodeId)}
            >
                <Trash2 aria-hidden="true" />
                Delete config
            </ContextMenuItem>
        {:else if volumeNodeId}
            {@const nodeId = volumeNodeId}
            {@const owner = actions.resourceType(resourceId ?? "")}
            <!-- A sandbox's volume, a volume card and a PersistentVolumeClaim have no Compose: only their settings, and a card's delete. -->
            {@const composed =
                owner !== "sandbox" &&
                owner !== "volume" &&
                owner !== "manifests"}
            <!-- Railway's volume menu: disconnect, its two tabs, then delete. -->
            {#if composed && actions.isVolumeMounted(nodeId)}
                <ContextMenuItem
                    onclick={() => actions.disconnectVolume(nodeId)}
                >
                    <HardDrive aria-hidden="true" />
                    Disconnect volume
                </ContextMenuItem>
                <ContextMenuSeparator />
            {/if}
            {#if composed}
                <ContextMenuItem
                    onclick={() => onopen(nodeId, "metrics")}
                >
                    <ChartColumn aria-hidden="true" />
                    View Metrics
                </ContextMenuItem>
            {/if}
            <ContextMenuItem
                onclick={() => onopen(nodeId, "settings")}
            >
                <Settings aria-hidden="true" />
                View Settings
            </ContextMenuItem>
            {#if owner !== "sandbox" && owner !== "manifests"}
                <ContextMenuSeparator />
                <ContextMenuItem
                    variant="destructive"
                    onclick={() => actions.removeVolume(nodeId)}
                >
                    <Trash2 aria-hidden="true" />
                    Delete volume
                </ContextMenuItem>
            {/if}
        {:else if target?.kind === "group"}
            {@const id = target.groupId}
            <!-- Railway's group actions, on the frame's own right-click too. -->
            <ContextMenuItem
                onclick={() => actions.edit("rename", id)}
            >
                Rename
            </ContextMenuItem>
            <ContextMenuItem
                onclick={() => actions.edit("icon-upload", id)}
            >
                Upload icon
            </ContextMenuItem>
            <ContextMenuItem
                onclick={() => actions.edit("icon-link", id)}
            >
                Icon from link
            </ContextMenuItem>
            <ContextMenuItem
                onclick={() => actions.toggleCollapsed(id)}
            >
                {actions.isCollapsed(id)
                    ? "Show contents"
                    : "Hide contents"}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
                onclick={() => actions.edit("duplicate", id)}
            >
                <CopyPlus aria-hidden="true" />
                Duplicate…
            </ContextMenuItem>
            <ContextMenuItem onclick={() => actions.edit("move", id)}>
                <FolderInput aria-hidden="true" />
                Move to Project…
            </ContextMenuItem>
            <ContextMenuItem onclick={() => actions.edit("copy", id)}>
                <Copy aria-hidden="true" />
                Copy to Project…
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
                variant="destructive"
                onclick={() => actions.edit("delete-group", id)}
            >
                <Trash2 aria-hidden="true" />
                Delete group
            </ContextMenuItem>
        {:else if target?.kind === "node" && resourceId}
            {@const card = target}
            {@const id = resourceId}
            {@const imported = actions.isImported(id)}
            <!-- Railway's service menu starts with its group: start a new one, or tick another. -->
            <ContextMenuSub>
                <ContextMenuSubTrigger>
                    <Group aria-hidden="true" />
                    Group
                </ContextMenuSubTrigger>
                <ContextMenuSubPopup class="min-w-52">
                    <ContextMenuItem
                        onclick={() => actions.edit("new-group", id)}
                    >
                        <Plus aria-hidden="true" />
                        New Group…
                    </ContextMenuItem>
                    {#if card.groupId}
                        <ContextMenuItem
                            onclick={() => actions.setGroup(id, null)}
                        >
                            <Ungroup aria-hidden="true" />
                            Remove from Group
                        </ContextMenuItem>
                    {/if}
                    {#if groups.length}
                        <ContextMenuSeparator />
                    {/if}
                    {#each groups as group (group.id)}
                        <!-- Picking a group acts at once, like Railway; its own group takes it out. -->
                        <ContextMenuCheckboxItem
                            closeOnClick
                            checked={group.id === card.groupId}
                            onCheckedChange={() =>
                                actions.setGroup(
                                    id,
                                    group.id === card.groupId
                                        ? null
                                        : group.id,
                                )}
                        >
                            {group.name}
                        </ContextMenuCheckboxItem>
                    {/each}
                </ContextMenuSubPopup>
            </ContextMenuSub>
            {#if card.services > 0 && !kubernetes}
                <ContextMenuItem
                    onclick={() => actions.edit("move-service", id)}
                >
                    <ArrowRightLeft aria-hidden="true" />
                    Move service…
                </ContextMenuItem>
            {/if}
            <!-- Only Compose resources have Deploy settings; a sandbox's service has none. -->
            {#if card.services > 0 && !kubernetes && actions.resourceType(id) !== "sandbox"}
                <ContextMenuItem
                    onclick={() => {
                        // After opening: selecting another card clears the panel's filter.
                        onopen(card.nodeId, "settings");
                        void settingsFilter.set("replicas");
                    }}
                >
                    <Layers aria-hidden="true" />
                    Scale…
                </ContextMenuItem>
            {/if}
            <ContextMenuSeparator />
            {#each imported ? importedViews : observed ? views : views.filter((view) => view.tab !== "metrics") as view (view.tab)}
                <ContextMenuItem
                    onclick={() => {
                        if (target?.kind === "node")
                            onopen(target.nodeId, view.tab);
                    }}
                >
                    <view.icon aria-hidden="true" />
                    {view.label}
                </ContextMenuItem>
            {/each}

            {@const runState = actions.runState(id)}
            {@const redeployable =
                !imported &&
                deploysFromSpec(actions.resourceType(id))}
            {#if redeployable || runState}
                <ContextMenuSeparator />
                {#if redeployable}
                    <!-- Staged edits ship through the apply bar instead. -->
                    <ContextMenuItem
                        disabled={!actions.canRedeploy(id)}
                        onclick={() => actions.redeploy(id)}
                    >
                        <RotateCw aria-hidden="true" />
                        Redeploy
                    </ContextMenuItem>
                {/if}
                {#if runState === "stopped"}
                    <ContextMenuItem
                        onclick={() => actions.setRunning(id, true)}
                    >
                        <Play aria-hidden="true" />
                        Start
                    </ContextMenuItem>
                {:else if runState === "running"}
                    {@const blocked = actions.stopBlocked(id)}
                    <!-- A disabled item gets no hover, so the reason is written under it. -->
                    <ContextMenuItem
                        disabled={blocked !== undefined}
                        class="flex-wrap"
                        onclick={() => actions.setRunning(id, false)}
                    >
                        <Square aria-hidden="true" />
                        Stop
                        {#if blocked}
                            <span
                                class="max-w-60 basis-full ps-6 text-xs text-muted-foreground"
                            >
                                {blocked}
                            </span>
                        {/if}
                    </ContextMenuItem>
                {/if}
            {/if}

            <!-- An imported workload stays where it was imported: a copy would deploy it again. -->
            {#if !imported}
                <ContextMenuSeparator />
                <ContextMenuItem
                    onclick={() => actions.edit("duplicate", id)}
                >
                    <CopyPlus aria-hidden="true" />
                    Duplicate…
                </ContextMenuItem>
                <ContextMenuItem
                    onclick={() => actions.edit("move", id)}
                >
                    <FolderInput aria-hidden="true" />
                    Move to Project…
                </ContextMenuItem>
                <ContextMenuItem
                    onclick={() => actions.edit("copy", id)}
                >
                    <Copy aria-hidden="true" />
                    Copy to Project…
                </ContextMenuItem>
            {/if}
            <ContextMenuSeparator />
            <ContextMenuLinkItem
                href="/projects/{projectId}/{resourceId}"
            >
                <ExternalLink aria-hidden="true" />
                Open resource page
            </ContextMenuLinkItem>
            <ContextMenuSeparator />
            {#if actions.isPendingDelete(id)}
                <ContextMenuItem onclick={() => actions.restore(id)}>
                    <Undo2 aria-hidden="true" />
                    Undo delete
                </ContextMenuItem>
            {:else}
                <ContextMenuItem
                    variant="destructive"
                    onclick={() => actions.remove(id)}
                >
                    <Trash2 aria-hidden="true" />
                    {imported
                        ? "Remove from canvas"
                        : "Delete resource"}
                </ContextMenuItem>
            {/if}
        {:else if !canAdd}
            <ContextMenuGroup>
                <ContextMenuGroupLabel>
                    Clowder manages this project's services
                </ContextMenuGroupLabel>
            </ContextMenuGroup>
        {:else}
            <!-- Railway's canvas menu: the same choices as + Add. -->
            <ContextMenuGroup>
                <ContextMenuGroupLabel>
                    Add New Service
                </ContextMenuGroupLabel>
                <ContextMenuItem onclick={() => onaddpage("git")}>
                    <GitBranch aria-hidden="true" />
                    Git Repository
                </ContextMenuItem>
                <ContextMenuItem
                    onclick={() => onaddpage("template")}
                >
                    <Layers aria-hidden="true" />
                    Template
                </ContextMenuItem>
                <ContextMenuItem
                    onclick={() => onaddpage("database")}
                >
                    <Database aria-hidden="true" />
                    Database
                </ContextMenuItem>
                <ContextMenuItem onclick={() => onaddpage("docker")}>
                    <Container aria-hidden="true" />
                    Docker Image
                </ContextMenuItem>
                {#if canAddVolume}
                    <ContextMenuItem
                        onclick={() => onaddpage("volume")}
                    >
                        <HardDrive aria-hidden="true" />
                        Volume
                    </ContextMenuItem>
                    <ContextMenuItem
                        onclick={() => onaddpage("config")}
                    >
                        <FileCog aria-hidden="true" />
                        Config
                    </ContextMenuItem>
                {/if}

                <ContextMenuItem onclick={() => onaddpage("bucket")}>
                    <BucketIcon aria-hidden="true" />
                    Bucket
                </ContextMenuItem>

                <ContextMenuItem
                    onclick={() => void addSandbox.set(true)}
                >
                    <SquareTerminal aria-hidden="true" />
                    Sandbox
                </ContextMenuItem>

                <ContextMenuItem onclick={onaddempty}>
                    <FileCode aria-hidden="true" />
                    Empty Compose
                </ContextMenuItem>
            </ContextMenuGroup>
        {/if}
    </ContextMenuPopup>
</ContextMenu>
