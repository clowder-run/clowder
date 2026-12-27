<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import AdminSearch from "$lib/components/admin/admin-search.svelte";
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
    import { Button } from "$lib/components/ui/button";
    import { DataTable } from "$lib/components/ui/data-table";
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
        createQuery,
        keepPreviousData,
    } from "@tanstack/svelte-query";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import Buildings from "$lib/lunicons/BuildingsIcon.svelte";
    import Clock from "$lib/lunicons/ClockIcon.svelte";
    import Cube from "$lib/lunicons/CubeIcon.svelte";
    import Stack from "$lib/lunicons/LayersIcon.svelte";
    import Users from "$lib/lunicons/UsersIcon.svelte";
    import { Debounced } from "runed";
    import type { Component } from "svelte";

    const list = useQueryStates(
        { q: parseAsString.withDefault(""), page: pageParser },
        { shallow: true, scroll: false },
    );

    const debounced = new Debounced(() => list.q.current, 400);

    const organizationsQuery = createQuery(() =>
        orpc.admin.listOrganizations.queryOptions({
            input: {
                q: debounced.current || undefined,
                limit: listPageSize,
                offset: (list.page.current - 1) * listPageSize,
            },
            // Keeps the rows on screen while a search loads.
            placeholderData: keepPreviousData,
        }),
    );

    const items = $derived(organizationsQuery.data?.items ?? []);

    const total = $derived(organizationsQuery.data?.total ?? 0);

    const totalPages = $derived(
        Math.max(1, Math.ceil(total / listPageSize)),
    );

    // Stand-in values that give the skeleton a real row's shape.
    const placeholder: (typeof items)[number] = {
        id: "placeholder",
        name: "Organization",
        logo: null,
        createdAt: new Date(),
        owners: ["owner@example.com"],
        members: 1,
        clusters: 1,
        resources: 10,
        lastActiveAt: new Date(),
    };

    useHeaderActions(search);
</script>

<svelte:head><title>Organizations / Clowder</title></svelte:head>

{#snippet search()}
    <AdminSearch
        label="Search organizations"
        bind:value={
            () => list.q.current,
            (q) => {
                void list.set({ q, page: 1 });
            }
        }
    />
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

{#snippet heading(title: string, Icon: Component, numeric = false)}
    <TableHead class={numeric ? "text-right" : undefined}>
        <span class="inline-flex items-center gap-1.5">
            <Icon class="size-3.5 opacity-70" aria-hidden="true" />
            {title}
        </span>
    </TableHead>
{/snippet}

{#snippet row(organization: (typeof items)[number])}
    <TableRow>
        <TableCell>
            <div class="flex items-center gap-3">
                <Avatar class="size-8 rounded-lg">
                    {#if organization.logo}
                        <AvatarImage src={organization.logo} alt="" />
                    {/if}
                    <AvatarFallback
                        class="overflow-hidden rounded-[inherit]"
                    >
                        <DitherAvatar name={organization.name} />
                    </AvatarFallback>
                </Avatar>
                <div class="min-w-0">
                    <span class="block truncate font-medium">
                        {organization.name}
                    </span>
                    <span
                        class="mt-0.5 block truncate text-xs text-muted-foreground"
                    >
                        {organization.owners.join(", ") || "No owner"}
                    </span>
                </div>
            </div>
        </TableCell>
        <TableCell class="text-right tabular-nums">
            {organization.members}
        </TableCell>
        <TableCell class="text-right tabular-nums">
            {organization.clusters}
        </TableCell>
        <TableCell class="text-right tabular-nums">
            {organization.resources}
        </TableCell>
        <TableCell
            class="text-right whitespace-nowrap text-muted-foreground"
            title={`Created ${formatDate(organization.createdAt)}`}
        >
            {organization.lastActiveAt
                ? ago(organization.lastActiveAt, Date.now())
                : "Never"}
        </TableCell>
    </TableRow>
{/snippet}

<div class="w-full space-y-6 pt-6">
    {#if organizationsQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                {organizationsQuery.error.message}
            </AlertDescription>
        </Alert>
    {:else}
        <DataTable
            title="Organizations"
            meta={organizationsQuery.data && `${total} total`}
            loading={organizationsQuery.isPending}
            colSpan={5}
            isEmpty={items.length === 0}
            emptyTitle="No matching organizations"
            emptyDescription="No organizations match your search."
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
                    {@render heading("Name", Buildings)}
                    {@render heading("Members", Users, true)}
                    {@render heading("Clusters", Stack, true)}
                    {@render heading("Resources", Cube, true)}
                    {@render heading("Last active", Clock, true)}
                </TableRow>
            {/snippet}
            {#snippet placeholderRow()}
                {@render row(placeholder)}
            {/snippet}
            {#each items as organization (organization.id)}
                {@render row(organization)}
            {/each}
        </DataTable>
    {/if}
</div>
