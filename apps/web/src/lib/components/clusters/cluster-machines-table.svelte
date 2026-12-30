<script lang="ts" module>
    import type { AppRouterClient } from "@clowder/api/routers/index";

    type Cluster = NonNullable<
        Awaited<ReturnType<AppRouterClient["cluster"]["getCluster"]>>
    >;

    /** A machine as the sidecar's diagnostics see it. */
    export type Machine = NonNullable<
        Cluster["diagnostics"]
    >["machines"][number];

    /** What a machine is, which diagnostics leave out. */
    export type MachineInfo = Awaited<
        ReturnType<AppRouterClient["cluster"]["listMachines"]>
    >[number];
</script>

<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
    } from "$lib/components/ui/empty";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import {
        Menu,
        MenuItem,
        MenuLinkItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import {
        Meter,
        MeterIndicator,
        MeterTrack,
    } from "$lib/components/ui/meter";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import {
        bytes,
        cores,
        usageLevel,
        usedOfTotal,
        type UsageAmount,
    } from "$lib/observability";
    import { cn } from "$lib/utils";
    import ChartLine from "$lib/lunicons/LineChartIcon.svelte";
    import Cpu from "$lib/lunicons/CpuIcon.svelte";
    import Cube from "$lib/lunicons/CubeIcon.svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import HardDrive from "$lib/lunicons/HardDriveIcon.svelte";
    import HardDrives from "$lib/lunicons/ServerIcon.svelte";
    import Info from "$lib/lunicons/InfoIcon.svelte";
    import Memory from "$lib/lunicons/MemoryIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import Stack from "$lib/lunicons/LayersIcon.svelte";
    import Trash from "$lib/lunicons/TrashIcon.svelte";
    import { outdatedVersions, type MachineUsage } from "./attention";
    import OsLogo from "./os-logo.svelte";
    import { machineSystem } from "./os";

    // Without onadd and onremove, as for members, machines can't be added or removed.
    let {
        clusterId,
        machines,
        info,
        usage,
        pending,
        ondetails,
        ondisk,
        onadd,
        onremove,
    }: {
        clusterId: string;
        machines: Machine[];
        /** By machine ID, like `usage`. Undefined while it loads. */
        info: Map<string, MachineInfo> | undefined;
        /** Null while the cluster's monitoring doesn't run. */
        usage: Map<string, MachineUsage> | null;
        /** Whether the first usage is still loading. */
        pending: boolean;
        ondetails: (machine: Machine) => void;
        ondisk: (machine: Machine) => void;
        onadd?: () => void;
        onremove?: (machine: Machine) => void;
    } = $props();

    const outdated = $derived(outdatedVersions(machines));

    const levels = {
        normal: "bg-primary",
        warning: "bg-warning",
        critical: "bg-destructive",
    };

    const columns = $derived(
        usage
            ? [
                  { label: "CPU", icon: Cpu },
                  { label: "Memory", icon: Memory },
                  { label: "Disk", icon: HardDrive },
              ]
            : [
                  { label: "Uncloud", icon: Stack },
                  { label: "Docker", icon: Cube },
              ],
    );

    /** Uncloud calls a healthy machine `Up`; anything else is worth showing. */
    function trouble(state: string) {
        switch (state.toLowerCase()) {
            case "up":
                return null;
            case "down":
                return "error";
            default:
                return "warning";
        }
    }
</script>

{#snippet amount(
    machine: Machine,
    kind: keyof MachineUsage,
    format: (value: number | null) => string,
)}
    {@const value: UsageAmount | undefined = usage?.get(machine.id)?.[kind]}
    <TableCell>
        <Skeleton
            loading={pending}
            label="Loading {kind} of {machine.name}"
        >
            <div class="min-w-24 space-y-1.5">
                <span class="block tabular-nums">
                    {#if pending}
                        0 / 0 GiB
                    {:else if value?.total}
                        {usedOfTotal(value.used, value.total, format)}
                    {:else}
                        <span class="text-muted-foreground">
                            No data
                        </span>
                    {/if}
                </span>
                {#if value?.percent}
                    <Meter
                        value={Math.min(value.percent, 100)}
                        aria-label="{machine.name} {kind}"
                    >
                        <MeterTrack class="h-1.5 rounded-full">
                            <MeterIndicator
                                class={cn(
                                    "rounded-full",
                                    levels[
                                        usageLevel(
                                            kind,
                                            value.percent,
                                        )
                                    ],
                                )}
                            />
                        </MeterTrack>
                    </Meter>
                {:else}
                    <div class="h-1.5 rounded-full bg-input"></div>
                {/if}
            </div>
        </Skeleton>
    </TableCell>
{/snippet}

<Frame class="min-w-0">
    <FrameHeader
        class="flex-row items-center justify-between gap-3 px-2.5 py-2.5"
    >
        <FrameTitle class="flex items-center gap-2">
            Machines
            <Badge variant="secondary">{machines.length}</Badge>
        </FrameTitle>
        {#if onadd}
            <Button size="sm" onclick={onadd}>
                <Plus class="size-4" aria-hidden="true" />
                Add machine
            </Button>
        {/if}
    </FrameHeader>
    {#if machines.length === 0}
        <FramePanel class="p-0">
            <Empty class="p-8 md:py-8">
                <EmptyHeader>
                    <EmptyDescription>
                        No machines were reported for this cluster.
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        </FramePanel>
    {:else}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    {#each [{ label: "Machine", icon: HardDrives }, ...columns] as { label, icon: Icon } (label)}
                        <TableHead>
                            <span
                                class="inline-flex items-center gap-1.5"
                            >
                                <Icon
                                    class="size-3.5 opacity-70"
                                    aria-hidden="true"
                                />
                                {label}
                            </span>
                        </TableHead>
                    {/each}
                    <TableHead class="w-10">
                        <span class="sr-only">Actions</span>
                    </TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each machines as machine (machine.id)}
                    {@const about = info?.get(machine.id)}
                    {@const badge = trouble(machine.state)}
                    {@const behind = outdated.get(machine.id)}
                    <TableRow>
                        <TableCell class="min-w-54 whitespace-normal">
                            <span class="flex items-center gap-2.5">
                                <OsLogo os={about?.os ?? null} />
                                <span class="min-w-0">
                                    <span
                                        class="flex flex-wrap items-center gap-x-2"
                                    >
                                        <span
                                            class="line-clamp-1 leading-5 font-medium wrap-anywhere"
                                            title={machine.name}
                                        >
                                            {machine.name}
                                        </span>
                                        {#if badge}
                                            <Badge variant={badge}>
                                                {machine.state}
                                            </Badge>
                                        {/if}
                                        {#if behind && usage}
                                            <Badge
                                                variant="warning"
                                                title={behind.join(
                                                    ", ",
                                                )}
                                            >
                                                {behind[0]}
                                            </Badge>
                                        {/if}
                                    </span>
                                    {#if !info}
                                        <Skeleton
                                            loading
                                            label="Loading the OS of {machine.name}"
                                        >
                                            <span
                                                class="text-xs leading-4"
                                            >
                                                Linux, amd64
                                            </span>
                                        </Skeleton>
                                    {:else if about?.os}
                                        <span
                                            class="line-clamp-1 text-xs leading-4 text-muted-foreground wrap-anywhere"
                                            title={about.os}
                                        >
                                            {machineSystem(
                                                about.os,
                                                about.arch,
                                            )}
                                        </span>
                                    {/if}
                                    {#if machine.error}
                                        <span
                                            class="block max-w-80 text-xs leading-4 text-destructive-foreground wrap-anywhere"
                                        >
                                            {machine.error}
                                        </span>
                                    {/if}
                                </span>
                            </span>
                        </TableCell>
                        {#if usage}
                            {@render amount(machine, "cpu", cores)}
                            {@render amount(machine, "memory", bytes)}
                            {@render amount(machine, "disk", bytes)}
                        {:else}
                            {#each [["Uncloud", machine.daemonVersion], ["Docker", machine.dockerVersion]] as [name, version] (name)}
                                <TableCell
                                    class={cn(
                                        "tabular-nums",
                                        behind?.includes(
                                            `${name} ${version}`,
                                        ) &&
                                            "text-warning-foreground",
                                    )}
                                >
                                    {version ?? "Unknown"}
                                </TableCell>
                            {/each}
                        {/if}
                        <TableCell class="text-end">
                            <Menu>
                                <MenuTrigger
                                    class={cn(
                                        buttonVariants({
                                            variant: "ghost",
                                            size: "icon-sm",
                                        }),
                                        "text-muted-foreground hover:text-foreground",
                                    )}
                                    aria-label={`Actions for ${machine.name}`}
                                >
                                    <Ellipsis
                                        class="size-4"
                                        aria-hidden="true"
                                    />
                                </MenuTrigger>
                                <MenuPopup align="end">
                                    <MenuItem
                                        onclick={() =>
                                            ondetails(machine)}
                                    >
                                        <Info aria-hidden="true" />
                                        Details
                                    </MenuItem>
                                    <MenuItem
                                        onclick={() =>
                                            ondisk(machine)}
                                    >
                                        <HardDrive
                                            aria-hidden="true"
                                        />
                                        Disk usage
                                    </MenuItem>
                                    {#if usage}
                                        <MenuLinkItem
                                            href="/observability/machines?clusters={clusterId}&machine={encodeURIComponent(
                                                `${clusterId}:${machine.id}`,
                                            )}"
                                        >
                                            <ChartLine
                                                aria-hidden="true"
                                            />
                                            Metrics
                                        </MenuLinkItem>
                                    {/if}
                                    <!-- Clowder can't remove the machine it reaches the cluster through. -->
                                    {#if onremove && !machine.connected}
                                        <MenuItem
                                            variant="destructive"
                                            onclick={() =>
                                                onremove(machine)}
                                        >
                                            <Trash
                                                aria-hidden="true"
                                            />
                                            Remove machine
                                        </MenuItem>
                                    {/if}
                                </MenuPopup>
                            </Menu>
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {/if}
</Frame>
