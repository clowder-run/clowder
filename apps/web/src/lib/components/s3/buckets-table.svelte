<!-- A connection's buckets: what uses each, how much it stores and what can be done with it. -->
<script lang="ts">
    import BucketIcon from "$lib/components/shared/bucket-icon.svelte";
    import HardDrive from "$lib/components/shared/hard-drive-icon.svelte";
    import { newProjectHref } from "$lib/api/hrefs";
    import { orpc } from "$lib/api/orpc";
    import { Badge } from "$lib/components/ui/badge";
    import { buttonVariants } from "$lib/components/ui/button";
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
        MenuGroup,
        MenuGroupLabel,
        MenuItem,
        MenuLinkItem,
        MenuPopup,
        MenuSeparator,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import {
        Meter,
        MeterIndicator,
        MeterTrack,
    } from "$lib/components/ui/meter";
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
        usageLevel,
        usedOfTotal,
    } from "$lib/observability";
    import { s3BucketStatusVariant } from "$lib/s3";
    import { createQuery } from "@tanstack/svelte-query";
    import Cube from "phosphor-svelte/lib/CubeIcon";
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import Files from "phosphor-svelte/lib/FilesIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import {
        bucketFill,
        bucketHref,
        type S3Bucket,
        type S3Connection,
    } from "./s3";

    let {
        connection,
        onlimit,
    }: {
        connection: Pick<S3Connection, "id" | "bucket" | "buckets">;
        onlimit: (bucket: S3Bucket) => void;
    } = $props();

    const projectsQuery = createQuery(() =>
        orpc.projects.listProjects.queryOptions(),
    );

    // The largest first; ones that aren't measured yet last.
    const buckets = $derived(
        connection.buckets.toSorted(
            (a, b) =>
                (b.usage?.size ?? -1) - (a.usage?.size ?? -1) ||
                a.name.localeCompare(b.name),
        ),
    );

    // Keys for a single bucket can't make another.
    const canCreate = $derived(
        !connection.bucket || !connection.buckets.length,
    );

    // Without room for them, a bucket and what it stores are what counts.
    const wide = "@max-xl:hidden";

    const columns = [
        { label: "Bucket", icon: BucketIcon, class: "w-full" },
        { label: "Used by", icon: Cube, class: wide },
        { label: "Stored", icon: HardDrive, class: "text-end" },
        { label: "Files", icon: Files, class: `text-end ${wide}` },
    ];

    const levels = {
        normal: "bg-primary",
        warning: "bg-warning",
        critical: "bg-destructive",
    };

    const compact = new Intl.NumberFormat(undefined, {
        notation: "compact",
        maximumFractionDigits: 1,
    });
</script>

<Frame class="@container min-w-0">
    <FrameHeader
        class="flex-row items-center justify-between gap-3 px-2.5 py-2.5"
    >
        <FrameTitle class="flex items-center gap-2 leading-7">
            Buckets
            <Badge variant="secondary">{buckets.length}</Badge>
        </FrameTitle>
        {#if canCreate}
            <Menu>
                <MenuTrigger
                    class={buttonVariants({
                        variant: "outline",
                        size: "sm",
                    })}
                >
                    <Plus aria-hidden="true" />
                    {connection.bucket
                        ? "Import bucket"
                        : "New bucket"}
                </MenuTrigger>
                <MenuPopup align="end">
                    {#if projectsQuery.data?.length}
                        <MenuGroup>
                            <MenuGroupLabel>Create in</MenuGroupLabel>
                            {#each projectsQuery.data as project (project.id)}
                                <MenuLinkItem
                                    href="/projects/{project.id}/create/bucket?connectionId={connection.id}"
                                >
                                    <span class="max-w-56 truncate">
                                        {project.name}
                                    </span>
                                </MenuLinkItem>
                            {/each}
                        </MenuGroup>
                        <MenuSeparator />
                    {/if}
                    <MenuLinkItem
                        href={newProjectHref(
                            `bucket?connectionId=${connection.id}`,
                        )}
                    >
                        New project
                    </MenuLinkItem>
                </MenuPopup>
            </Menu>
        {/if}
    </FrameHeader>
    {#if buckets.length}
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
                {#each buckets as bucket (bucket.resourceId)}
                    {@const { backupCluster } = bucket}
                    {@const href = bucketHref(bucket)}
                    {@const fill = bucketFill(bucket)}
                    <TableRow>
                        <TableCell
                            class="max-w-0 min-w-36 whitespace-normal"
                        >
                            <span class="flex items-center gap-2.5">
                                <BucketIcon
                                    class="size-5 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                />
                                <span
                                    class="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5"
                                >
                                    <svelte:element
                                        this={bucket.readable
                                            ? "a"
                                            : "span"}
                                        href={bucket.readable
                                            ? href
                                            : undefined}
                                        class={[
                                            "truncate leading-5 font-medium",
                                            bucket.readable &&
                                                "hover:underline",
                                        ]}
                                        title={bucket.name}
                                    >
                                        {bucket.name}
                                    </svelte:element>
                                    {#if backupCluster}
                                        <Badge variant="info">
                                            Backups
                                        </Badge>
                                    {/if}
                                    {#if !bucket.managed}
                                        <Badge variant="secondary">
                                            Imported
                                        </Badge>
                                    {/if}
                                    {#if bucket.status !== "ready"}
                                        <Badge
                                            variant={s3BucketStatusVariant[
                                                bucket.status
                                            ]}
                                            class="capitalize"
                                            title={bucket.error}
                                        >
                                            {bucket.status}
                                        </Badge>
                                    {/if}
                                </span>
                            </span>
                        </TableCell>
                        <TableCell class={wide}>
                            <span
                                class="block max-w-32 truncate leading-5 @2xl:max-w-44"
                                title={backupCluster?.name ??
                                    bucket.resourceName}
                            >
                                {backupCluster?.name ??
                                    bucket.resourceName}
                            </span>
                            <span
                                class="block max-w-32 truncate text-xs leading-5 text-muted-foreground @2xl:max-w-44"
                            >
                                {backupCluster
                                    ? "Cluster"
                                    : bucket.projectName}
                            </span>
                        </TableCell>
                        <TableCell>
                            <span
                                class="ms-auto block w-28 space-y-1.5 text-end"
                            >
                                <span
                                    class="block leading-5 tabular-nums"
                                >
                                    {#if !bucket.usage}
                                        <span
                                            class="text-muted-foreground"
                                            title={bucket.readable
                                                ? "Buckets are measured every hour"
                                                : "You don't have access to this bucket"}
                                        >
                                            –
                                        </span>
                                    {:else if bucket.quota}
                                        {usedOfTotal(
                                            bucket.usage.size,
                                            bucket.quota,
                                            bytes,
                                        )}
                                    {:else}
                                        {bytes(bucket.usage.size)}
                                    {/if}
                                </span>
                                {#if fill !== null}
                                    <Meter
                                        value={fill}
                                        aria-label="{bucket.name} storage"
                                    >
                                        <MeterTrack
                                            class="h-1.5 rounded-full"
                                        >
                                            <MeterIndicator
                                                class={[
                                                    "rounded-full",
                                                    levels[
                                                        usageLevel(
                                                            "disk",
                                                            fill,
                                                        )
                                                    ],
                                                ]}
                                            />
                                        </MeterTrack>
                                    </Meter>
                                {/if}
                            </span>
                        </TableCell>
                        <TableCell
                            class="text-end text-muted-foreground tabular-nums {wide}"
                        >
                            {bucket.usage
                                ? compact.format(bucket.usage.objects)
                                : "–"}
                        </TableCell>
                        <TableCell class="text-end">
                            {#if bucket.readable}
                                <Menu>
                                    <MenuTrigger
                                        class={[
                                            buttonVariants({
                                                variant: "ghost",
                                                size: "icon-sm",
                                            }),
                                            "text-muted-foreground",
                                        ]}
                                        aria-label="Actions for {bucket.name}"
                                    >
                                        <Ellipsis
                                            aria-hidden="true"
                                        />
                                    </MenuTrigger>
                                    <MenuPopup align="end">
                                        {#if backupCluster}
                                            <MenuLinkItem {href}>
                                                Open backups
                                            </MenuLinkItem>
                                        {:else}
                                            <MenuLinkItem {href}>
                                                Open files
                                            </MenuLinkItem>
                                            <MenuItem
                                                disabled={bucket.status !==
                                                    "ready"}
                                                onclick={() =>
                                                    onlimit(bucket)}
                                            >
                                                {bucket.quota
                                                    ? "Change limit"
                                                    : "Set a limit"}
                                            </MenuItem>
                                            <MenuLinkItem
                                                href="{href}&tab=settings"
                                            >
                                                Open settings
                                            </MenuLinkItem>
                                        {/if}
                                    </MenuPopup>
                                </Menu>
                            {/if}
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {:else}
        <FramePanel class="p-0">
            <Empty class="p-8 md:py-8">
                <EmptyHeader>
                    <EmptyDescription>
                        No buckets yet.
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        </FramePanel>
    {/if}
</Frame>
