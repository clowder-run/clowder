<script lang="ts">
    import { clusterServiceHref } from "$lib/api/hrefs";
    import { orpc, queryClient } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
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
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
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
        deploymentStatusLabel,
        deploymentStatusVariant,
        isActiveDeploymentStatus,
    } from "$lib/deployments/status";
    import { cn } from "$lib/utils";
    import Cube from "$lib/lunicons/CubeIcon.svelte";
    import Database from "$lib/lunicons/DatabaseIcon.svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Hammer from "$lib/lunicons/HammerIcon.svelte";
    import HardDrives from "$lib/lunicons/ServerIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import Pulse from "$lib/lunicons/ActivityIcon.svelte";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import BuilderDialog from "./builder-dialog.svelte";

    let {
        clusterId,
        machines,
        canManage,
    }: {
        clusterId: string;
        machines: { id: string; name: string }[];
        canManage: boolean;
    } = $props();

    const view = useQueryStates(
        { dialog: parseAsString, builder: parseAsString },
        { shallow: true, scroll: false },
    );

    const buildersQuery = createQuery(() => ({
        ...orpc.cluster.listBuilders.queryOptions({
            input: { clusterId },
        }),
        // Follow a starting builder until it settles.
        refetchInterval: (query) =>
            query.state.data?.some(
                ({ deployment }) =>
                    deployment &&
                    isActiveDeploymentStatus(deployment.status),
            )
                ? 3000
                : false,
    }));

    const builders = $derived(buildersQuery.data ?? []);

    const selected = $derived(
        builders.find(({ id }) => id === view.builder.current),
    );

    function close() {
        void view.set({ dialog: null, builder: null });
    }

    const refresh = () =>
        queryClient.invalidateQueries({
            queryKey: orpc.cluster.listBuilders.key(),
        });

    const defaultMutation = createMutation(() =>
        orpc.cluster.setDefaultBuilder.mutationOptions({
            onSuccess: refresh,
        }),
    );

    const removeMutation = createMutation(() =>
        orpc.cluster.removeBuilder.mutationOptions({
            onSuccess: async () => {
                close();
                await refresh();
            },
        }),
    );
</script>

<Frame class="min-w-0">
    <FrameHeader
        class="flex-row items-center justify-between gap-3 px-2.5 py-3"
    >
        <FrameTitle>Builders</FrameTitle>
        {#if canManage}
            <Button
                size="sm"
                onclick={() =>
                    void view.set({ dialog: "add-builder" })}
            >
                <Plus class="size-4" aria-hidden="true" />
                Add builder
            </Button>
        {/if}
    </FrameHeader>
    {#if buildersQuery.isError || defaultMutation.isError}
        <Alert variant="error" class="mb-1">
            <AlertDescription>
                {(buildersQuery.error ?? defaultMutation.error)
                    ?.message}
            </AlertDescription>
        </Alert>
    {/if}
    {#if buildersQuery.isPending}
        <FramePanel class="p-0">
            <Skeleton loading label="Loading builders">
                <p class="flex h-11 items-center px-4 text-sm">
                    Builder on machine-1
                </p>
            </Skeleton>
        </FramePanel>
    {:else if builders.length === 0}
        <FramePanel>
            <Empty class="p-4 md:py-4">
                <EmptyHeader>
                    <EmptyDescription>
                        Add a builder to deploy services that have a
                        Dockerfile instead of an image.
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        </FramePanel>
    {:else}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <TableHead>
                        <span
                            class="inline-flex items-center gap-1.5"
                        >
                            <Hammer
                                class="size-3.5 opacity-70"
                                aria-hidden="true"
                            />
                            Builder
                        </span>
                    </TableHead>
                    <TableHead>
                        <span
                            class="inline-flex items-center gap-1.5"
                        >
                            <HardDrives
                                class="size-3.5 opacity-70"
                                aria-hidden="true"
                            />
                            Machine
                        </span>
                    </TableHead>
                    <TableHead>
                        <span
                            class="inline-flex items-center gap-1.5"
                        >
                            <Cube
                                class="size-3.5 opacity-70"
                                aria-hidden="true"
                            />
                            Runtime
                        </span>
                    </TableHead>
                    <TableHead>
                        <span
                            class="inline-flex items-center gap-1.5"
                        >
                            <Database
                                class="size-3.5 opacity-70"
                                aria-hidden="true"
                            />
                            Cache limit
                        </span>
                    </TableHead>
                    <TableHead>
                        <span
                            class="inline-flex items-center gap-1.5"
                        >
                            <Pulse
                                class="size-3.5 opacity-70"
                                aria-hidden="true"
                            />
                            Status
                        </span>
                    </TableHead>
                    <TableHead class="w-10">
                        <span class="sr-only">Actions</span>
                    </TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each builders as builder (builder.id)}
                    <TableRow>
                        <TableCell class="min-w-40">
                            <span class="flex items-center gap-2.5">
                                <Hammer
                                    class="size-4 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                />
                                <a
                                    class="truncate font-medium hover:underline"
                                    href={clusterServiceHref(
                                        clusterId,
                                        builder.id,
                                    )}
                                >
                                    {builder.name}
                                </a>
                                {#if builder.isDefault && builders.length > 1}
                                    <Badge variant="secondary">
                                        Default
                                    </Badge>
                                {/if}
                            </span>
                        </TableCell>
                        <TableCell>{builder.machine}</TableCell>
                        <TableCell>
                            {builder.runtime ?? "Docker default"}
                        </TableCell>
                        <TableCell class="tabular-nums">
                            {builder.cacheGb} GB
                        </TableCell>
                        <TableCell>
                            {#if builder.deployment}
                                <a
                                    href={`/deployments/${builder.deployment.id}`}
                                    aria-label={`Open the latest deployment of ${builder.name}`}
                                >
                                    <Badge
                                        variant={deploymentStatusVariant(
                                            builder.deployment.status,
                                        )}
                                    >
                                        {deploymentStatusLabel(
                                            builder.deployment.status,
                                        )}
                                    </Badge>
                                </a>
                            {/if}
                        </TableCell>
                        <TableCell class="text-end">
                            {#if canManage}
                                <Menu>
                                    <MenuTrigger
                                        class={cn(
                                            buttonVariants({
                                                variant: "ghost",
                                                size: "icon-sm",
                                            }),
                                            "text-muted-foreground hover:text-foreground",
                                        )}
                                        aria-label={`Actions for ${builder.name}`}
                                    >
                                        <Ellipsis
                                            class="size-4"
                                            aria-hidden="true"
                                        />
                                    </MenuTrigger>
                                    <MenuPopup align="end">
                                        <MenuItem
                                            onclick={() =>
                                                void view.set({
                                                    dialog: "edit-builder",
                                                    builder:
                                                        builder.id,
                                                })}
                                        >
                                            Edit
                                        </MenuItem>
                                        {#if !builder.isDefault}
                                            <MenuItem
                                                disabled={defaultMutation.isPending}
                                                onclick={() =>
                                                    defaultMutation.mutate(
                                                        {
                                                            clusterId,
                                                            builderId:
                                                                builder.id,
                                                        },
                                                    )}
                                            >
                                                Make default
                                            </MenuItem>
                                        {/if}
                                        <MenuItem
                                            variant="destructive"
                                            onclick={() => {
                                                removeMutation.reset();
                                                void view.set({
                                                    dialog: "remove-builder",
                                                    builder:
                                                        builder.id,
                                                });
                                            }}
                                        >
                                            Remove
                                        </MenuItem>
                                    </MenuPopup>
                                </Menu>
                            {/if}
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {/if}
</Frame>

<!-- Mounted per opening, so each starts with the builder's saved values. -->
{#if canManage && view.dialog.current === "add-builder"}
    <BuilderDialog {clusterId} {machines} onclose={close} />
{:else if canManage && view.dialog.current === "edit-builder" && selected}
    <BuilderDialog
        {clusterId}
        {machines}
        builder={selected}
        onclose={close}
    />
{/if}

<ConfirmDialog
    bind:open={
        () =>
            canManage &&
            view.dialog.current === "remove-builder" &&
            selected !== undefined,
        (open) => {
            if (!open) close();
        }
    }
    title={`Remove ${selected?.name ?? "builder"}?`}
    description="Its build cache is deleted. Services it built keep running, and resources that use it switch to the default builder."
    confirmLabel="Remove builder"
    pending={removeMutation.isPending}
    error={removeMutation.error?.message ?? ""}
    onconfirm={() => {
        if (selected)
            removeMutation.mutate({
                clusterId,
                builderId: selected.id,
            });
    }}
/>
