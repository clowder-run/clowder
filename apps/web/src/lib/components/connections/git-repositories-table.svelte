<!-- The repositories a connection reaches, each one step from being deployed. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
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
    import DataPagination from "$lib/components/ui/data-table/data-pagination.svelte";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
    } from "$lib/components/ui/empty";
    import {
        Frame,
        FrameFooter,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import {
        InputGroup,
        InputGroupAddon,
        InputGroupInput,
    } from "$lib/components/ui/input-group";
    import {
        Menu,
        MenuGroup,
        MenuGroupLabel,
        MenuLinkItem,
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
    import { pageParser } from "$lib/params/query-params";
    import { createQuery } from "@tanstack/svelte-query";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import Archive from "phosphor-svelte/lib/ArchiveIcon";
    import BookOpen from "phosphor-svelte/lib/BookOpenIcon";
    import Clock from "phosphor-svelte/lib/ClockIcon";
    import GitBranch from "phosphor-svelte/lib/GitBranchIcon";
    import Lock from "phosphor-svelte/lib/LockSimpleIcon";
    import Search from "phosphor-svelte/lib/MagnifyingGlassIcon";
    import { repositoryHref } from "./git";

    let {
        connectionId,
        generic,
    }: {
        connectionId: string;
        /** A server that can't list its repositories: these were typed in. */
        generic: boolean;
    } = $props();

    const PAGE_SIZE = 10;

    const now = Date.now();

    const query = createQuery(() =>
        orpc.connections.getRepositories.queryOptions({
            input: { connectionId },
        }),
    );

    const projectsQuery = createQuery(() =>
        orpc.projects.listProjects.queryOptions(),
    );

    const view = useQueryStates(
        { q: parseAsString.withDefault(""), page: pageParser },
        { shallow: true, scroll: false },
    );

    // The ones being worked on first.
    const repositories = $derived(
        (query.data?.repositories ?? []).toSorted(
            (a, b) =>
                (b.updatedAt?.getTime() ?? 0) -
                    (a.updatedAt?.getTime() ?? 0) ||
                a.name.localeCompare(b.name),
        ),
    );

    const found = $derived(
        repositories.filter(({ name }) =>
            name
                .toLowerCase()
                .includes(view.q.current.trim().toLowerCase()),
        ),
    );

    const totalPages = $derived(
        Math.max(1, Math.ceil(found.length / PAGE_SIZE)),
    );

    const currentPage = $derived(
        Math.min(view.page.current, totalPages),
    );

    const shown = $derived(
        found.slice(
            (currentPage - 1) * PAGE_SIZE,
            currentPage * PAGE_SIZE,
        ),
    );

    // Without room for them, a repository's name and Deploy are what counts.
    const wide = "@max-xl:hidden";

    const columns = $derived([
        { label: "Repository", icon: BookOpen, class: "w-full" },
        { label: "Default branch", icon: GitBranch, class: wide },
        ...(generic
            ? []
            : [{ label: "Updated", icon: Clock, class: wide }]),
    ]);

    function createHref(
        projectId: string,
        repository: { url: string; defaultBranch: string },
    ) {
        const source = new URLSearchParams({
            connectionId,
            repositoryUrl: repository.url,
            branch: repository.defaultBranch,
        });

        return `/projects/${projectId}/create/git?${source}`;
    }
</script>

<Frame class="@container min-w-0">
    <FrameHeader
        class="flex-row items-center justify-between gap-3 px-2.5 py-2.5"
    >
        <FrameTitle class="flex items-center gap-2 leading-7">
            Repositories
            {#if query.isSuccess}
                <Badge variant="secondary">
                    {repositories.length}
                </Badge>
            {/if}
        </FrameTitle>
        {#if repositories.length > 1}
            <InputGroup class="w-56 max-w-1/2">
                <InputGroupInput
                    type="search"
                    size="sm"
                    placeholder="Search"
                    aria-label="Search repositories"
                    bind:value={
                        () => view.q.current,
                        (q) =>
                            void view.set({ q: q || null, page: 1 })
                    }
                />
                <InputGroupAddon>
                    <Search class="size-4" aria-hidden="true" />
                </InputGroupAddon>
            </InputGroup>
        {/if}
    </FrameHeader>
    {#if query.isPending}
        <FramePanel class="p-0">
            <Skeleton loading label="Loading repositories" count={5}>
                <p class="flex h-11 items-center px-3.5 text-sm">
                    owner/repository on main
                </p>
            </Skeleton>
        </FramePanel>
    {:else if query.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load repositories: {query.error.message}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="outline"
                    loading={query.isFetching}
                    onclick={() => void query.refetch()}
                >
                    Retry
                </Button>
            </AlertAction>
        </Alert>
    {:else if !shown.length}
        <FramePanel class="p-0">
            <Empty class="p-8 md:py-8">
                <EmptyHeader>
                    <EmptyDescription>
                        {view.q.current
                            ? "No repositories match your search."
                            : generic
                              ? "Edit the connection to add repository URLs."
                              : "This account has no repositories."}
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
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
                    <TableHead>
                        <span class="sr-only">Actions</span>
                    </TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each shown as repository (repository.url)}
                    {@const href = repositoryHref(repository.url)}
                    {@const slash =
                        repository.name.lastIndexOf("/") + 1}
                    {@const owner = repository.name.slice(0, slash)}
                    {@const name = repository.name.slice(slash)}
                    {@const Icon = repository.archived
                        ? Archive
                        : repository.private
                          ? Lock
                          : BookOpen}
                    <TableRow>
                        <TableCell
                            class="max-w-0 min-w-40 in-data-[variant=card]:py-2"
                        >
                            <span class="flex items-center gap-2.5">
                                <Icon
                                    class="size-4 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                />
                                <svelte:element
                                    this={href ? "a" : "span"}
                                    {href}
                                    target={href
                                        ? "_blank"
                                        : undefined}
                                    rel={href
                                        ? "noreferrer"
                                        : undefined}
                                    class={[
                                        // Flex, so no space shows between the two parts.
                                        "flex min-w-0",
                                        href && "hover:underline",
                                    ]}
                                    title={repository.url}
                                >
                                    <span
                                        class="shrink-10 truncate text-muted-foreground"
                                    >
                                        {owner}
                                    </span>
                                    <span
                                        class="truncate font-medium"
                                    >
                                        {name}
                                    </span>
                                </svelte:element>
                                {#if repository.private}
                                    <span class="sr-only">
                                        Private
                                    </span>
                                {/if}
                                {#if repository.archived}
                                    <Badge variant="secondary">
                                        Archived
                                    </Badge>
                                {/if}
                            </span>
                        </TableCell>
                        <TableCell
                            class="max-w-32 truncate text-muted-foreground in-data-[variant=card]:py-2 {wide}"
                            title={repository.defaultBranch}
                        >
                            {repository.defaultBranch || "–"}
                        </TableCell>
                        {#if !generic}
                            <TableCell
                                class="text-muted-foreground in-data-[variant=card]:py-2 {wide}"
                            >
                                {repository.updatedAt
                                    ? ago(repository.updatedAt, now)
                                    : "–"}
                            </TableCell>
                        {/if}
                        <TableCell
                            class="text-end in-data-[variant=card]:py-2"
                        >
                            <Menu>
                                <MenuTrigger
                                    class={buttonVariants({
                                        variant: "outline",
                                        size: "xs",
                                    })}
                                    aria-label="Deploy {repository.name}"
                                >
                                    Deploy
                                </MenuTrigger>
                                <MenuPopup align="end">
                                    {#if projectsQuery.data?.length}
                                        <MenuGroup>
                                            <MenuGroupLabel>
                                                Deploy to
                                            </MenuGroupLabel>
                                            {#each projectsQuery.data as project (project.id)}
                                                <MenuLinkItem
                                                    href={createHref(
                                                        project.id,
                                                        repository,
                                                    )}
                                                >
                                                    <span
                                                        class="max-w-56 truncate"
                                                    >
                                                        {project.name}
                                                    </span>
                                                </MenuLinkItem>
                                            {/each}
                                        </MenuGroup>
                                        <MenuSeparator />
                                    {/if}
                                    <MenuLinkItem
                                        href="/projects?dialog=create-project"
                                    >
                                        New project
                                    </MenuLinkItem>
                                </MenuPopup>
                            </Menu>
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
        {#if query.data.truncated}
            <p class="px-3.5 py-2 text-xs text-muted-foreground">
                The server returned only some of its repositories.
            </p>
        {/if}
        {#if totalPages > 1}
            <FrameFooter class="p-2">
                <DataPagination
                    bind:page={
                        () => currentPage,
                        (page) => void view.set({ page })
                    }
                    {totalPages}
                />
            </FrameFooter>
        {/if}
    {/if}
</Frame>
