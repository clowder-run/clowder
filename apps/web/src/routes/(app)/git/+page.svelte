<script lang="ts">
    import { goto } from "$app/navigation";
    import { page } from "$app/state";
    import { orpc } from "$lib/api/orpc";
    import GitDialogs, {
        addGitConnection,
        openGitDialog,
    } from "$lib/components/connections/git-dialogs.svelte";
    import GitProviderPicker from "$lib/components/connections/git-provider-picker.svelte";
    import GitResourceTile from "$lib/components/connections/git-resource-tile.svelte";
    import GitStatusBadge from "$lib/components/connections/git-status-badge.svelte";
    import { gitSignIn } from "$lib/components/connections/git";
    import ProviderIcon from "$lib/components/connections/provider-icon.svelte";
    import { testGitConnection } from "$lib/components/connections/test-git-connection";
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
    import Cube from "phosphor-svelte/lib/CubeIcon";
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import GitBranch from "phosphor-svelte/lib/GitBranchIcon";
    import Pencil from "phosphor-svelte/lib/PencilSimpleIcon";
    import Plugs from "phosphor-svelte/lib/PlugsConnectedIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Pulse from "phosphor-svelte/lib/PulseIcon";
    import Rocket from "phosphor-svelte/lib/RocketIcon";
    import Trash from "phosphor-svelte/lib/TrashIcon";
    import User from "phosphor-svelte/lib/UserIcon";
    import { onMount } from "svelte";

    let ready = $state(false);

    useHeaderActions(gitActions);

    onMount(() => {
        ready = true;
    });

    const connectionsQuery = createQuery(() =>
        orpc.connections.list.queryOptions(),
    );

    const resourcesQuery = createQuery(() =>
        orpc.connections.listResources.queryOptions(),
    );

    const testState = createMutation(testGitConnection);

    const now = Date.now();

    // The rest are counted, so a busy connection keeps its row one line high.
    const MAX_TILES = 5;

    const connections = $derived(
        (connectionsQuery.data?.connections ?? []).map(
            (connection) => {
                const resources = (resourcesQuery.data ?? []).filter(
                    ({ connectionId }) =>
                        connectionId === connection.id,
                );

                const deploys = resources.flatMap(
                    ({ lastDeploy }) =>
                        lastDeploy?.createdAt.getTime() ?? [],
                );

                return {
                    ...connection,
                    resources,
                    deployedAt: deploys.length
                        ? new Date(Math.max(...deploys))
                        : null,
                };
            },
        ),
    );

    // What a connection is called and whether it works stays; the rest needs room.
    const wide = "@max-4xl:hidden";

    const medium = "@max-2xl:hidden";

    const columns = [
        { label: "Connection", icon: GitBranch, class: "w-full" },
        { label: "Signs in as", icon: User, class: wide },
        { label: "Resources", icon: Cube, class: medium },
        { label: "Last deploy", icon: Rocket, class: wide },
        { label: "Status", icon: Pulse, class: "" },
    ];

    const oauthErrors = {
        configuration:
            "OAuth is not configured for this server. In Add connection (or Edit), select OAuth and set up a new OAuth application. An organization administrator can complete setup there, or use an access token instead.",
        forbidden:
            "Only an organization administrator can authorize a Git account. Check your session and organization.",
        invalid_request:
            "Authorization was cancelled or the provider returned an invalid response. Try connecting again.",
        invalid_state:
            "The authorization session expired or could not be verified. Start authorization again.",
        connection_mismatch:
            "This OAuth application does not match the connection's provider and server.",
        token_exchange_failed:
            "The provider could not complete authorization. Try again or use an access token.",
        invalid_token:
            "The provider did not return usable authorization. Try connecting again.",
        account_failed:
            "The authorized account could not be verified. Check the OAuth application's permissions.",
        failed: "Git account authorization failed. Try again or use an access token.",
    };

    const oauthStatus = $derived(page.url.searchParams.get("oauth"));

    const oauthError = $derived.by(() => {
        if (!oauthStatus || oauthStatus === "success") return "";

        const reason =
            oauthStatus === "error"
                ? (page.url.searchParams.get("reason") ?? "failed")
                : oauthStatus;

        return (
            Object.entries(oauthErrors).find(
                ([code]) => code === reason,
            )?.[1] ?? oauthErrors.failed
        );
    });
</script>

<svelte:head><title>Git connections / Clowder</title></svelte:head>

{#snippet gitActions()}
    <Button
        size="sm"
        disabled={!ready}
        onclick={() => openGitDialog("add-connection")}
        aria-label="Add connection"
    >
        <Plus aria-hidden="true" />
        <span class="max-sm:hidden">Add connection</span>
    </Button>
{/snippet}

<div class="w-full min-w-0 space-y-4 pt-4">
    <GitDialogs />
    {#if oauthStatus === "success"}
        <Alert variant="success">
            <AlertDescription>
                Git account authorized and connection saved.
            </AlertDescription>
        </Alert>
    {:else if oauthError}
        <Alert variant="error">
            <AlertDescription>{oauthError}</AlertDescription>
        </Alert>
    {/if}
    {#if connectionsQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load Git connections: {connectionsQuery
                    .error.message}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="outline"
                    loading={connectionsQuery.isFetching}
                    onclick={() => void connectionsQuery.refetch()}
                >
                    Retry
                </Button>
            </AlertAction>
        </Alert>
    {:else if connectionsQuery.isSuccess && !connections.length}
        <Empty framed>
            <EmptyHeader>
                <EmptyTitle>No Git connections yet</EmptyTitle>
            </EmptyHeader>
            <EmptyContent class="max-w-xl">
                <GitProviderPicker
                    disabled={!ready}
                    onpick={addGitConnection}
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
            {#if connectionsQuery.isPending}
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
                            {@const extra =
                                connection.resources.length -
                                MAX_TILES}
                            <TableRow
                                class="cursor-pointer"
                                onclick={() =>
                                    void goto(
                                        `/git/${connection.id}`,
                                    )}
                            >
                                <TableCell class="max-w-0 min-w-36">
                                    <span
                                        class="flex items-center gap-3"
                                    >
                                        <ProviderIcon
                                            provider={connection.provider}
                                            class="size-6"
                                        />
                                        <span class="min-w-0">
                                            <a
                                                href="/git/{connection.id}"
                                                class="block truncate leading-5 font-medium hover:underline"
                                                title={connection.name}
                                                onclick={(event) =>
                                                    event.stopPropagation()}
                                            >
                                                {connection.name}
                                            </a>
                                            <span
                                                class="block truncate text-xs leading-5 text-muted-foreground"
                                            >
                                                {connection.serverUrl.replace(
                                                    "https://",
                                                    "",
                                                )}
                                            </span>
                                        </span>
                                    </span>
                                </TableCell>
                                <TableCell
                                    class="max-w-40 truncate {wide}"
                                    title={connection.account?.login}
                                >
                                    {connection.account?.login ??
                                        gitSignIn(connection)}
                                </TableCell>
                                <TableCell
                                    class="in-data-[variant=card]:py-2.5 {medium}"
                                >
                                    <Skeleton
                                        loading={resourcesQuery.isPending}
                                        label="Loading {connection.name}'s resources"
                                    >
                                        <ul
                                            class="flex items-center gap-1"
                                        >
                                            {#each connection.resources.slice(0, MAX_TILES) as resource (resource.id)}
                                                <GitResourceTile
                                                    {resource}
                                                />
                                            {:else}
                                                <li
                                                    class="text-muted-foreground"
                                                >
                                                    –
                                                </li>
                                            {/each}
                                            {#if extra > 0}
                                                <li
                                                    class="ps-1 text-xs text-muted-foreground tabular-nums"
                                                >
                                                    +{extra}
                                                </li>
                                            {/if}
                                        </ul>
                                    </Skeleton>
                                </TableCell>
                                <TableCell
                                    class="text-muted-foreground {wide}"
                                >
                                    <Skeleton
                                        loading={resourcesQuery.isPending}
                                        label="Loading {connection.name}'s last deploy"
                                    >
                                        {connection.deployedAt
                                            ? ago(
                                                  connection.deployedAt,
                                                  now,
                                              )
                                            : resourcesQuery.isError
                                              ? "–"
                                              : "Never"}
                                    </Skeleton>
                                </TableCell>
                                <TableCell>
                                    <GitStatusBadge
                                        connectionId={connection.id}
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
                                                    void openGitDialog(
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
                                                    testState.mutate({
                                                        connectionId:
                                                            connection.id,
                                                    });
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
                                                    void openGitDialog(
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
