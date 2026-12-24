<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import ChannelDialog from "$lib/components/notifications/channel-dialog.svelte";
    import { testChannel } from "$lib/components/notifications/channel-test";
    import {
        channelStatus,
        channelTypes,
        deliveryTitle,
        eventSummary,
    } from "$lib/components/notifications/channels";
    import ServiceIcon from "$lib/components/notifications/service-icon.svelte";
    import ServicePicker from "$lib/components/notifications/service-picker.svelte";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertAction,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import {
        Empty,
        EmptyContent,
        EmptyHeader,
        EmptyTitle,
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
        MenuSeparator,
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
    import { ago } from "$lib/format";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import BellRinging from "phosphor-svelte/lib/BellRingingIcon";
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import Lightning from "phosphor-svelte/lib/LightningIcon";
    import PaperPlaneTilt from "phosphor-svelte/lib/PaperPlaneTiltIcon";
    import Pause from "phosphor-svelte/lib/PauseIcon";
    import Pencil from "phosphor-svelte/lib/PencilSimpleIcon";
    import Play from "phosphor-svelte/lib/PlayIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Pulse from "phosphor-svelte/lib/PulseIcon";
    import Trash from "phosphor-svelte/lib/TrashIcon";
    import { onMount } from "svelte";

    let ready = $state(false);

    useHeaderActions(channelActions);

    onMount(() => {
        ready = true;
    });

    const view = useQueryStates(
        {
            dialog: parseAsString,
            channel: parseAsString,
            service: parseAsString,
        },
        { shallow: true, scroll: false },
    );

    const channelsQuery = createQuery(() =>
        orpc.notifications.list.queryOptions(),
    );

    const channels = $derived(channelsQuery.data ?? []);

    const selected = $derived(
        channels.find(({ id }) => id === view.channel.current),
    );

    const refresh = () =>
        queryClient.invalidateQueries({
            queryKey: orpc.notifications.list.key(),
        });

    const testState = createMutation(testChannel);

    const enabledState = createMutation(() =>
        orpc.notifications.setEnabled.mutationOptions({
            onSuccess: refresh,
        }),
    );

    const removeState = createMutation(() =>
        orpc.notifications.remove.mutationOptions({
            onSuccess: async () => {
                close();
                await refresh();
            },
        }),
    );

    const now = Date.now();

    // What a channel is called and whether it works stays; the rest needs room.
    const wide = "@max-xl:hidden";

    const columns = [
        { label: "Channel", icon: BellRinging, class: "" },
        { label: "Gets", icon: Lightning, class: wide },
        { label: "Last message", icon: PaperPlaneTilt, class: wide },
        { label: "Status", icon: Pulse, class: "" },
    ];

    function openDialog(dialog: string, channel?: string) {
        removeState.reset();
        void view.set({ dialog, channel: channel ?? null });
    }

    function close() {
        void view.set({ dialog: null, channel: null });
    }
</script>

<svelte:head>
    <title>Notification Channels / Clowder</title>
</svelte:head>

{#snippet channelActions()}
    <Button
        size="sm"
        disabled={!ready}
        onclick={() => openDialog("add-channel")}
        aria-label="Add channel"
    >
        <Plus aria-hidden="true" />
        <span class="max-sm:hidden">Add channel</span>
    </Button>
{/snippet}

<div class="w-full min-w-0 pt-4">
    {#if channelsQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load channels: {channelsQuery.error.message}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="outline"
                    loading={channelsQuery.isFetching}
                    onclick={() => void channelsQuery.refetch()}
                >
                    Retry
                </Button>
            </AlertAction>
        </Alert>
    {:else if channelsQuery.isSuccess && !channels.length}
        <Empty framed>
            <EmptyHeader>
                <EmptyTitle>No notification channels yet</EmptyTitle>
            </EmptyHeader>
            <EmptyContent class="max-w-md">
                <ServicePicker
                    disabled={!ready}
                    onpick={(service) =>
                        void view.set({
                            dialog: "add-channel",
                            service,
                        })}
                />
            </EmptyContent>
        </Empty>
    {:else}
        <Frame class="@container min-w-0">
            <FrameHeader class="px-2.5 py-3">
                <FrameTitle class="flex items-center gap-2">
                    <h2>Channels</h2>
                    {#if channels.length}
                        <Badge variant="secondary">
                            {channels.length}
                        </Badge>
                    {/if}
                </FrameTitle>
            </FrameHeader>
            {#if channelsQuery.isPending}
                <FramePanel class="p-0">
                    <Skeleton
                        loading
                        label="Loading channels"
                        count={3}
                    >
                        <p
                            class="flex h-16 items-center px-3.5 text-sm"
                        >
                            Deployments channel
                        </p>
                    </Skeleton>
                </FramePanel>
            {:else}
                <Table variant="card">
                    <TableHeader>
                        <TableRow>
                            {#each columns as { label, icon: Icon, class: className } (label)}
                                <TableHead class={className}>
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
                        {#each channels as channel (channel.id)}
                            {@const status = channelStatus(channel)}
                            {@const { lastDelivery } = channel}
                            {@const faded =
                                !channel.enabled && "opacity-64"}
                            <TableRow
                                class="cursor-pointer"
                                onclick={() =>
                                    openDialog(
                                        "edit-channel",
                                        channel.id,
                                    )}
                            >
                                <TableCell
                                    class="min-w-40 whitespace-normal"
                                >
                                    <span
                                        class={[
                                            "flex items-center gap-3",
                                            faded,
                                        ]}
                                    >
                                        <ServiceIcon
                                            type={channel.type}
                                            class="size-6"
                                        />
                                        <span class="min-w-0">
                                            <button
                                                type="button"
                                                class="line-clamp-1 cursor-pointer text-start leading-5 font-medium wrap-anywhere hover:underline"
                                                title={channel.name}
                                                aria-label="Edit {channel.name}"
                                            >
                                                {channel.name}
                                            </button>
                                            <span
                                                class="block text-xs leading-5 text-muted-foreground"
                                            >
                                                {channelTypes[
                                                    channel.type
                                                ].label}
                                            </span>
                                        </span>
                                    </span>
                                </TableCell>
                                <TableCell
                                    class="min-w-44 whitespace-normal {wide}"
                                >
                                    <ul
                                        class={[
                                            "flex flex-wrap gap-x-4 gap-y-0.5 leading-5",
                                            faded,
                                        ]}
                                    >
                                        {#each eventSummary(channel.events) as { label, names } (label)}
                                            <li>
                                                <span
                                                    class="text-muted-foreground"
                                                >
                                                    {label}
                                                </span>
                                                {names}
                                            </li>
                                        {/each}
                                    </ul>
                                </TableCell>
                                <TableCell
                                    class="min-w-44 whitespace-normal {wide}"
                                >
                                    {#if lastDelivery}
                                        {@const title =
                                            deliveryTitle(
                                                lastDelivery,
                                            )}
                                        <span
                                            class={[
                                                "line-clamp-1 leading-5 wrap-anywhere",
                                                faded,
                                            ]}
                                            {title}
                                        >
                                            {title}
                                        </span>
                                        <span
                                            class={[
                                                "line-clamp-2 text-xs leading-5 wrap-anywhere",
                                                lastDelivery.error
                                                    ? "text-destructive-foreground"
                                                    : "text-muted-foreground",
                                                faded,
                                            ]}
                                            title={lastDelivery.error}
                                        >
                                            {lastDelivery.error
                                                ? `Failed ${ago(lastDelivery.at, now)}: ${lastDelivery.error}`
                                                : ago(
                                                      lastDelivery.at,
                                                      now,
                                                  )}
                                        </span>
                                    {:else}
                                        <span
                                            class="text-muted-foreground"
                                        >
                                            None yet
                                        </span>
                                    {/if}
                                </TableCell>
                                <TableCell>
                                    <Badge variant={status.variant}>
                                        {status.label}
                                    </Badge>
                                </TableCell>
                                <TableCell class="text-end">
                                    <Menu>
                                        <MenuTrigger
                                            class={[
                                                buttonVariants({
                                                    variant: "ghost",
                                                    size: "icon-sm",
                                                }),
                                                "text-muted-foreground",
                                            ]}
                                            aria-label="Actions for {channel.name}"
                                            onclick={(event) =>
                                                event.stopPropagation()}
                                        >
                                            <Ellipsis
                                                aria-hidden="true"
                                            />
                                        </MenuTrigger>
                                        <MenuPopup align="end">
                                            <MenuItem
                                                disabled={testState.isPending}
                                                onclick={(event) => {
                                                    event.stopPropagation();
                                                    testState.mutate({
                                                        channelId:
                                                            channel.id,
                                                    });
                                                }}
                                            >
                                                <PaperPlaneTilt
                                                    aria-hidden="true"
                                                />
                                                Send test
                                            </MenuItem>
                                            <MenuItem
                                                onclick={(event) => {
                                                    event.stopPropagation();
                                                    openDialog(
                                                        "edit-channel",
                                                        channel.id,
                                                    );
                                                }}
                                            >
                                                <Pencil
                                                    aria-hidden="true"
                                                />
                                                Edit
                                            </MenuItem>
                                            <MenuItem
                                                onclick={(event) => {
                                                    event.stopPropagation();
                                                    enabledState.mutate(
                                                        {
                                                            channelId:
                                                                channel.id,
                                                            enabled:
                                                                !channel.enabled,
                                                        },
                                                    );
                                                }}
                                            >
                                                {#if channel.enabled}
                                                    <Pause
                                                        aria-hidden="true"
                                                    />
                                                    Pause
                                                {:else}
                                                    <Play
                                                        aria-hidden="true"
                                                    />
                                                    Resume
                                                {/if}
                                            </MenuItem>
                                            <MenuSeparator />
                                            <MenuItem
                                                variant="destructive"
                                                onclick={(event) => {
                                                    event.stopPropagation();
                                                    openDialog(
                                                        "remove-channel",
                                                        channel.id,
                                                    );
                                                }}
                                            >
                                                <Trash
                                                    aria-hidden="true"
                                                />
                                                Remove
                                            </MenuItem>
                                        </MenuPopup>
                                    </Menu>
                                </TableCell>
                            </TableRow>
                        {/each}
                    </TableBody>
                </Table>
            {/if}
        </Frame>
    {/if}
</div>

<ChannelDialog
    channel={selected}
    bind:open={
        () =>
            view.dialog.current === "add-channel" ||
            (view.dialog.current === "edit-channel" &&
                selected !== undefined),
        (open) => {
            if (!open) close();
        }
    }
/>

<ConfirmDialog
    bind:open={
        () =>
            view.dialog.current === "remove-channel" &&
            selected !== undefined,
        (open) => {
            if (!open) close();
        }
    }
    title="Remove {selected?.name ?? 'this channel'}?"
    description="It stops getting notifications. Adding it back means entering its details again."
    confirmLabel="Remove"
    pending={removeState.isPending}
    error={removeState.error?.message ?? ""}
    onconfirm={() => {
        if (selected) removeState.mutate({ channelId: selected.id });
    }}
/>
