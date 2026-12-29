<script lang="ts">
    import { authClient } from "$lib/api/auth-client";
    import { orpc, queryClient } from "$lib/api/orpc";
    import AdminSearch from "$lib/components/admin/admin-search.svelte";
    import SetPasswordDialog from "$lib/components/admin/set-password-dialog.svelte";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import DitherAvatar from "$lib/components/shared/dither-avatar.svelte";
    import { useHeaderActions } from "$lib/components/sidebar/header-actions";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        Avatar,
        AvatarFallback,
        AvatarImage,
    } from "$lib/components/ui/avatar";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import { DataTable } from "$lib/components/ui/data-table";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import {
        TableCell,
        TableHead,
        TableRow,
    } from "$lib/components/ui/table";
    import { ago, formatDate } from "$lib/format";
    import {
        listPageSize,
        pageParser,
    } from "$lib/params/query-params";
    import {
        createMutation,
        createQuery,
        keepPreviousData,
    } from "@tanstack/svelte-query";
    import {
        parseAsString,
        parseAsStringLiteral,
        useQueryStates,
    } from "nuqs-svelte";
    import Buildings from "$lib/lunicons/BuildingsIcon.svelte";
    import Calendar from "$lib/lunicons/CalendarBlankIcon.svelte";
    import Clock from "$lib/lunicons/ClockIcon.svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Key from "$lib/lunicons/KeyIcon.svelte";
    import Prohibit from "$lib/lunicons/BanIcon.svelte";
    import Shield from "$lib/lunicons/ShieldIcon.svelte";
    import SignOut from "$lib/lunicons/LogOutIcon.svelte";
    import Trash from "$lib/lunicons/TrashIcon.svelte";
    import User from "$lib/lunicons/UserIcon.svelte";
    import { Debounced } from "runed";
    import type { Component } from "svelte";

    let { data } = $props();

    const filters = [
        { value: "all", label: "All users" },
        { value: "admins", label: "Instance admins" },
        { value: "banned", label: "Banned" },
    ] as const;

    const list = useQueryStates(
        {
            q: parseAsString.withDefault(""),
            filter: parseAsStringLiteral(
                filters.map(({ value }) => value),
            ).withDefault("all"),
            page: pageParser,
        },
        { shallow: true, scroll: false },
    );

    const debounced = new Debounced(() => list.q.current, 400);

    const usersQuery = createQuery(() => {
        const filter = list.filter.current;

        return orpc.admin.listUsers.queryOptions({
            input: {
                q: debounced.current || undefined,
                filter: filter === "all" ? undefined : filter,
                limit: listPageSize,
                offset: (list.page.current - 1) * listPageSize,
            },
            // Keeps the rows on screen while a search loads.
            placeholderData: keepPreviousData,
        });
    });

    const items = $derived(usersQuery.data?.items ?? []);

    const total = $derived(usersQuery.data?.total ?? 0);

    const totalPages = $derived(
        Math.max(1, Math.ceil(total / listPageSize)),
    );

    type Account = (typeof items)[number];

    // Stand-in values that give the skeleton a real row's shape.
    const placeholder: Account = {
        id: "placeholder",
        name: "Person name",
        email: "person@example.com",
        image: null,
        isAdmin: false,
        isBanned: false,
        organizations: ["Organization"],
        createdAt: new Date(),
        lastSeenAt: new Date(),
    };

    const actions = {
        promote: {
            title: "Make instance admin?",
            description:
                "can then manage every user, organization and setting on this install.",
            confirmLabel: "Make admin",
            run: (userId: string) =>
                authClient.admin.setRole({ userId, role: "admin" }),
        },
        demote: {
            title: "Remove instance admin?",
            description:
                "keeps their account and organizations, but can't open the admin area anymore.",
            confirmLabel: "Remove admin",
            run: (userId: string) =>
                authClient.admin.setRole({ userId, role: "user" }),
        },
        signOut: {
            title: "Sign out everywhere?",
            description:
                "will have to sign in again on every device.",
            confirmLabel: "Sign out",
            run: (userId: string) =>
                authClient.admin.revokeUserSessions({ userId }),
        },
        ban: {
            title: "Ban user?",
            description:
                "will be signed out and can't sign in until you unban them.",
            confirmLabel: "Ban user",
            run: (userId: string) =>
                authClient.admin.banUser({ userId }),
        },
        unban: {
            title: "Unban user?",
            description: "will be able to sign in again.",
            confirmLabel: "Unban user",
            run: (userId: string) =>
                authClient.admin.unbanUser({ userId }),
        },
        remove: {
            title: "Delete user?",
            description:
                "will be permanently deleted, along with any empty organization only they belong to. This can't be undone.",
            confirmLabel: "Delete user",
            run: (userId: string) =>
                authClient.admin.removeUser({ userId }),
        },
    };

    let confirming = $state<{
        action: keyof typeof actions;
        account: Account;
    }>();

    let confirmOpen = $state(false);

    let passwordFor = $state<Account>();

    const act = createMutation(() => ({
        mutationFn: async ({
            action,
            account,
        }: NonNullable<typeof confirming>) => {
            const { error } = await actions[action].run(account.id);

            if (error)
                throw new Error(
                    error.message ?? "That didn't work. Try again.",
                );
        },
        onSuccess: async () => {
            confirmOpen = false;
            await queryClient.invalidateQueries({
                queryKey: orpc.admin.key(),
            });

            // Deleting or unbanning the only user of the last page leaves it empty.
            if (items.length === 0 && list.page.current > 1)
                void list.set({ page: list.page.current - 1 });
        },
    }));

    function ask(action: keyof typeof actions, account: Account) {
        act.reset();
        confirming = { action, account };
        confirmOpen = true;
    }

    useHeaderActions(toolbar);
</script>

<svelte:head><title>Users / Clowder</title></svelte:head>

{#snippet toolbar()}
    <div class="flex flex-wrap items-center justify-end gap-2">
        <AdminSearch
            label="Search users"
            bind:value={
                () => list.q.current,
                (q) => {
                    void list.set({ q, page: 1 });
                }
            }
        />
        <Select
            items={[...filters]}
            bind:value={
                () => list.filter.current,
                (filter) => {
                    void list.set({ filter, page: 1 });
                }
            }
        >
            <SelectTrigger class="w-40" aria-label="Filter users">
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                {#each filters as filter (filter.value)}
                    <SelectItem
                        value={filter.value}
                        label={filter.label}
                    >
                        {filter.label}
                    </SelectItem>
                {/each}
            </SelectContent>
        </Select>
    </div>
{/snippet}

{#snippet firstPage()}
    <!-- A saved link can point past the last page, where the pagination is hidden. -->
    <Button
        size="sm"
        variant="outline"
        onclick={() => void list.set({ page: 1 })}
    >
        Go to first page
    </Button>
{/snippet}

{#snippet heading(title: string, Icon: Component)}
    <TableHead>
        <span class="inline-flex items-center gap-1.5">
            <Icon class="size-3.5 opacity-70" aria-hidden="true" />
            {title}
        </span>
    </TableHead>
{/snippet}

{#snippet row(account: Account)}
    {@const isSelf = account.email === data.user.email}
    <TableRow>
        <TableCell>
            <div class="flex items-center gap-3">
                <Avatar class="size-8">
                    {#if account.image}
                        <AvatarImage src={account.image} alt="" />
                    {/if}
                    <AvatarFallback
                        class="overflow-hidden rounded-[inherit]"
                    >
                        <DitherAvatar name={account.name} />
                    </AvatarFallback>
                </Avatar>
                <div class="min-w-0">
                    <span class="flex items-center gap-2 font-medium">
                        <span class="truncate">{account.name}</span>
                        {#if isSelf}
                            <span
                                class="font-normal text-muted-foreground"
                            >
                                (you)
                            </span>
                        {/if}
                        {#if account.isAdmin}
                            <Badge variant="secondary">
                                Instance admin
                            </Badge>
                        {/if}
                        {#if account.isBanned}
                            <Badge variant="error">Banned</Badge>
                        {/if}
                    </span>
                    <span
                        class="mt-0.5 block truncate text-xs text-muted-foreground"
                    >
                        {account.email}
                    </span>
                </div>
            </div>
        </TableCell>
        <TableCell
            class="max-w-64 truncate text-muted-foreground"
            title={account.organizations.join(", ")}
        >
            {account.organizations.join(", ") || "None"}
        </TableCell>
        <TableCell class="whitespace-nowrap text-muted-foreground">
            {formatDate(account.createdAt)}
        </TableCell>
        <TableCell class="whitespace-nowrap text-muted-foreground">
            {account.lastSeenAt
                ? ago(account.lastSeenAt, Date.now())
                : "Signed out"}
        </TableCell>
        <TableCell class="w-10 text-right">
            <!-- Your own account is managed from Settings. -->
            {#if !isSelf}
                <Menu>
                    <MenuTrigger
                        class={buttonVariants({
                            variant: "ghost",
                            size: "icon-sm",
                        })}
                        aria-label={`Actions for ${account.name}`}
                    >
                        <Ellipsis class="size-4" aria-hidden="true" />
                    </MenuTrigger>
                    <MenuPopup align="end">
                        <MenuItem
                            onclick={() => (passwordFor = account)}
                        >
                            <Key aria-hidden="true" />
                            Set password
                        </MenuItem>
                        <MenuItem
                            onclick={() => ask("signOut", account)}
                        >
                            <SignOut aria-hidden="true" />
                            Sign out everywhere
                        </MenuItem>
                        <MenuItem
                            onclick={() =>
                                ask(
                                    account.isAdmin
                                        ? "demote"
                                        : "promote",
                                    account,
                                )}
                        >
                            <Shield aria-hidden="true" />
                            {account.isAdmin
                                ? "Remove instance admin"
                                : "Make instance admin"}
                        </MenuItem>
                        <MenuItem
                            onclick={() =>
                                ask(
                                    account.isBanned
                                        ? "unban"
                                        : "ban",
                                    account,
                                )}
                        >
                            <Prohibit aria-hidden="true" />
                            {account.isBanned ? "Unban" : "Ban"}
                        </MenuItem>
                        <MenuItem
                            variant="destructive"
                            onclick={() => ask("remove", account)}
                        >
                            <Trash aria-hidden="true" />
                            Delete
                        </MenuItem>
                    </MenuPopup>
                </Menu>
            {/if}
        </TableCell>
    </TableRow>
{/snippet}

<div class="w-full space-y-6 pt-6">
    {#if usersQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                {usersQuery.error.message}
            </AlertDescription>
        </Alert>
    {:else}
        <DataTable
            title="Users"
            meta={usersQuery.data && `${total} total`}
            loading={usersQuery.isPending}
            colSpan={5}
            isEmpty={items.length === 0}
            emptyTitle="No matching users"
            emptyDescription="Try another search or filter."
            emptyAction={list.page.current > 1
                ? firstPage
                : undefined}
            bind:page={
                () => list.page.current,
                (page) => {
                    void list.set({ page }, { history: "push" });
                }
            }
            {totalPages}
        >
            {#snippet header()}
                <TableRow>
                    {@render heading("Name", User)}
                    {@render heading("Organizations", Buildings)}
                    {@render heading("Joined", Calendar)}
                    {@render heading("Last seen", Clock)}
                    <TableHead class="w-10">
                        <span class="sr-only">Actions</span>
                    </TableHead>
                </TableRow>
            {/snippet}
            {#snippet placeholderRow()}
                {@render row(placeholder)}
            {/snippet}
            {#each items as account (account.id)}
                {@render row(account)}
            {/each}
        </DataTable>
    {/if}
</div>

{#if confirming}
    {@const action = actions[confirming.action]}
    <ConfirmDialog
        bind:open={confirmOpen}
        title={action.title}
        description={`${confirming.account.email} ${action.description}`}
        confirmLabel={action.confirmLabel}
        pending={act.isPending}
        error={act.error?.message}
        onconfirm={() => {
            if (confirming && !act.isPending) act.mutate(confirming);
        }}
    />
{/if}

{#if passwordFor}
    <SetPasswordDialog
        user={passwordFor}
        onclose={() => (passwordFor = undefined)}
    />
{/if}
