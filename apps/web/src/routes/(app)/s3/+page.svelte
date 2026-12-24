<script lang="ts">
    import { goto } from "$app/navigation";
    import { orpc } from "$lib/api/orpc";
    import DeleteConnectionDialog from "$lib/components/s3/delete-s3-connection-dialog.svelte";
    import ProviderIcon from "$lib/components/s3/provider-icon.svelte";
    import S3ConnectionDialog from "$lib/components/s3/s3-connection-dialog.svelte";
    import S3ProviderPicker from "$lib/components/s3/s3-provider-picker.svelte";
    import S3StatusBadge from "$lib/components/s3/s3-status-badge.svelte";
    import {
        announceS3Test,
        testS3Connection,
    } from "$lib/components/s3/s3-test";
    import BucketIcon from "$lib/components/shared/bucket-icon.svelte";
    import HardDrive from "$lib/components/shared/hard-drive-icon.svelte";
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
    import { bytes } from "$lib/observability";
    import { s3TestPollInterval, savedS3Connection } from "$lib/s3";
    import { s3Providers } from "@clowder/s3/providers";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import Database from "phosphor-svelte/lib/DatabaseIcon";
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import Pencil from "phosphor-svelte/lib/PencilSimpleIcon";
    import Plugs from "phosphor-svelte/lib/PlugsConnectedIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Pulse from "phosphor-svelte/lib/PulseIcon";
    import Trash from "phosphor-svelte/lib/TrashIcon";
    import { onMount } from "svelte";

    let ready = $state(false);

    useHeaderActions(connectionActions);

    onMount(() => {
        ready = true;
    });

    const view = useQueryStates(
        {
            dialog: parseAsString,
            provider: parseAsString,
            connection: parseAsString,
        },
        { shallow: true, scroll: false },
    );

    const listQuery = createQuery(() => ({
        ...orpc.s3.list.queryOptions(),
        refetchInterval: ({ state: { data } }) =>
            data
                ?.map(({ lastTestedAt }) =>
                    s3TestPollInterval(lastTestedAt),
                )
                .find(Boolean) ?? false,
    }));

    const testState = createMutation(testS3Connection);

    const connections = $derived(listQuery.data ?? []);

    const selected = $derived(
        connections.find(({ id }) => id === view.connection.current),
    );

    // What a connection is called and whether it works stays; the rest needs room.
    const wide = "@max-xl:hidden";

    const columns = [
        { label: "Connection", icon: Database, class: "w-full" },
        {
            label: "Buckets",
            icon: BucketIcon,
            class: `text-end ${wide}`,
        },
        {
            label: "Stored",
            icon: HardDrive,
            class: `text-end ${wide}`,
        },
        { label: "Status", icon: Pulse, class: "" },
    ];

    function openDialog(dialog: string, connection?: string) {
        void view.set({ dialog, connection: connection ?? null });
    }

    function close() {
        void view.set({ dialog: null, connection: null });
    }
</script>

<svelte:head><title>S3 connections / Clowder</title></svelte:head>

{#snippet connectionActions()}
    <Button
        size="sm"
        disabled={!ready}
        onclick={() => openDialog("create-connection")}
        aria-label="Add connection"
    >
        <Plus aria-hidden="true" />
        <span class="max-sm:hidden">Add connection</span>
    </Button>
{/snippet}

<div class="w-full min-w-0 pt-4">
    {#if listQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load S3 connections: {listQuery.error
                    .message}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="outline"
                    loading={listQuery.isFetching}
                    onclick={() => void listQuery.refetch()}
                >
                    Retry
                </Button>
            </AlertAction>
        </Alert>
    {:else if listQuery.isSuccess && !connections.length}
        <Empty framed>
            <EmptyHeader>
                <EmptyTitle>No S3 connections yet</EmptyTitle>
            </EmptyHeader>
            <EmptyContent class="max-w-xl">
                <S3ProviderPicker
                    disabled={!ready}
                    onpick={(provider) =>
                        void view.set({
                            dialog: "create-connection",
                            provider,
                        })}
                />
            </EmptyContent>
        </Empty>
    {:else}
        <Frame class="@container min-w-0">
            <FrameHeader class="px-2.5 py-3">
                <FrameTitle class="flex items-center gap-2">
                    <h2>Connections</h2>
                    {#if connections.length}
                        <Badge variant="secondary">
                            {connections.length}
                        </Badge>
                    {/if}
                </FrameTitle>
            </FrameHeader>
            {#if listQuery.isPending}
                <FramePanel class="p-0">
                    <Skeleton
                        loading
                        label="Loading connections"
                        count={3}
                    >
                        <p
                            class="flex h-16 items-center px-3.5 text-sm"
                        >
                            Connection name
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
                        {#each connections as connection (connection.id)}
                            <TableRow
                                class="cursor-pointer"
                                onclick={() =>
                                    void goto(`/s3/${connection.id}`)}
                            >
                                <TableCell class="max-w-0 min-w-40">
                                    <span
                                        class="flex items-center gap-3"
                                    >
                                        <ProviderIcon
                                            provider={connection.provider}
                                            class="size-6"
                                        />
                                        <span class="min-w-0">
                                            <a
                                                href="/s3/{connection.id}"
                                                class="block truncate leading-5 font-medium hover:underline"
                                                title={connection.name}
                                                onclick={(event) =>
                                                    event.stopPropagation()}
                                            >
                                                {connection.name}
                                            </a>
                                            <span
                                                class="block truncate text-xs leading-5 text-muted-foreground"
                                                title={connection.endpoint}
                                            >
                                                {s3Providers[
                                                    connection
                                                        .provider
                                                ].name}, {new URL(
                                                    connection.endpoint,
                                                )
                                                    .host}{connection.bucket
                                                    ? `/${connection.bucket}`
                                                    : ""}
                                            </span>
                                        </span>
                                    </span>
                                </TableCell>
                                <TableCell
                                    class="text-end tabular-nums {wide}"
                                >
                                    {connection.buckets}
                                </TableCell>
                                <TableCell
                                    class="text-end tabular-nums {wide}"
                                >
                                    {connection.storedBytes
                                        ? bytes(
                                              connection.storedBytes,
                                          )
                                        : "–"}
                                </TableCell>
                                <TableCell>
                                    <S3StatusBadge
                                        status={connection.lastTestStatus}
                                    />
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
                                            aria-label="Actions for {connection.name}"
                                            onclick={(event) =>
                                                event.stopPropagation()}
                                        >
                                            <Ellipsis
                                                aria-hidden="true"
                                            />
                                        </MenuTrigger>
                                        <MenuPopup align="end">
                                            <MenuItem
                                                onclick={(event) => {
                                                    event.stopPropagation();
                                                    openDialog(
                                                        "edit-connection",
                                                        connection.id,
                                                    );
                                                }}
                                            >
                                                <Pencil
                                                    aria-hidden="true"
                                                />
                                                Edit
                                            </MenuItem>
                                            <MenuItem
                                                disabled={testState.isPending}
                                                onclick={(event) => {
                                                    event.stopPropagation();
                                                    testState.mutate(
                                                        savedS3Connection(
                                                            connection,
                                                        ),
                                                        announceS3Test,
                                                    );
                                                }}
                                            >
                                                <Plugs
                                                    aria-hidden="true"
                                                />
                                                Test connection
                                            </MenuItem>
                                            <MenuSeparator />
                                            <MenuItem
                                                variant="destructive"
                                                onclick={(event) => {
                                                    event.stopPropagation();
                                                    openDialog(
                                                        "delete-connection",
                                                        connection.id,
                                                    );
                                                }}
                                            >
                                                <Trash
                                                    aria-hidden="true"
                                                />
                                                Delete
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

<S3ConnectionDialog
    connection={selected}
    bind:open={
        () =>
            view.dialog.current === "create-connection" ||
            (view.dialog.current === "edit-connection" &&
                selected !== undefined),
        (open) => {
            if (!open) close();
        }
    }
/>

<DeleteConnectionDialog
    connection={selected}
    bind:open={
        () =>
            view.dialog.current === "delete-connection" &&
            selected !== undefined,
        (open) => {
            if (!open) close();
        }
    }
/>
