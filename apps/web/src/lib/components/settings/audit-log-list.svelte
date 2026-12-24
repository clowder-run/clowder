<!-- The entries of an organization's audit log, or of the install's own in the admin area. -->
<script lang="ts">
    import type { AppRouterClient } from "@clowder/api/routers/index";
    import { auditActions } from "@clowder/db/audit-actions";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Table,
        TableBody,
        TableCell,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import { ago } from "$lib/format";
    import Clock from "phosphor-svelte/lib/ClockCounterClockwiseIcon";
    import Globe from "phosphor-svelte/lib/GlobeSimpleIcon";
    import KeyRound from "phosphor-svelte/lib/KeyIcon";
    import Lightning from "phosphor-svelte/lib/LightningIcon";
    import User from "phosphor-svelte/lib/UserIcon";
    import { onMount, type Snippet } from "svelte";
    import PersonAvatar from "$lib/components/shared/person-avatar.svelte";
    import ColumnHead from "./column-head.svelte";
    import SettingsSection from "./settings-section.svelte";

    let {
        log,
        entries,
        emptyTitle,
        actions,
    }: {
        /** The infinite query the entries come from. */
        log: {
            error: Error | null;
            isSuccess: boolean;
            isPending: boolean;
            hasNextPage: boolean;
            isFetchingNextPage: boolean;
            fetchNextPage: () => void;
        };
        entries: Awaited<
            ReturnType<AppRouterClient["audit"]["list"]>
        >["entries"];
        emptyTitle: string;
        actions?: Snippet;
    } = $props();

    let now = $state(Date.now());

    onMount(() => {
        const clock = setInterval(() => (now = Date.now()), 30_000);

        return () => clearInterval(clock);
    });

    /** `deleteVolumes: true` reads as "delete volumes: true". */
    function detailText(
        details: (typeof entries)[number]["details"],
    ) {
        return Object.entries(details ?? {})
            .map(
                ([key, value]) =>
                    `${key.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`)}: ${value}`,
            )
            .join(" · ");
    }

    // On a phone, who did it from where goes under the action.
    const wide = "@max-xl:hidden";
</script>

<SettingsSection
    title="Audit log"
    error={log.error?.message}
    loading={log.isPending}
    loadingRows={8}
    empty={log.isSuccess && entries.length === 0 && emptyTitle}
    {actions}
>
    {#if entries.length}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <ColumnHead icon={Lightning} label="Action" />
                    <ColumnHead icon={User} label="By" class={wide} />
                    <ColumnHead
                        icon={Globe}
                        label="IP address"
                        class={wide}
                    />
                    <ColumnHead icon={Clock} label="When" />
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each entries as entry (entry.id)}
                    {@const by =
                        entry.actorEmail ??
                        entry.actorName ??
                        "Unnamed key"}
                    {@const details = detailText(entry.details)}
                    <TableRow>
                        <TableCell class="min-w-48 whitespace-normal">
                            <span
                                class="leading-5 wrap-anywhere"
                                title={entry.targetId}
                            >
                                <span class="text-muted-foreground">
                                    {auditActions[entry.action]}
                                </span>
                                <span class="font-medium">
                                    {entry.targetName ??
                                        entry.targetId ??
                                        ""}
                                </span>
                            </span>
                            {#if entry.outcome === "failure"}
                                <Badge
                                    variant="error"
                                    class="ms-1"
                                    title={entry.errorCode}
                                >
                                    Failed
                                </Badge>
                            {:else if entry.outcome === "started"}
                                <Badge
                                    variant="warning"
                                    class="ms-1"
                                    title="Clowder never recorded how this ended. It may still be running."
                                >
                                    No outcome
                                </Badge>
                            {/if}
                            {#if details}
                                <span
                                    class="line-clamp-2 text-xs leading-4 wrap-anywhere text-muted-foreground"
                                    title={details}
                                >
                                    {details}
                                </span>
                            {/if}
                            <span
                                class="block text-xs leading-4 wrap-anywhere text-muted-foreground @xl:hidden"
                            >
                                {#if entry.actorType === "api_key"}
                                    <KeyRound
                                        class="inline size-3.5 align-text-bottom"
                                        aria-label="API key"
                                    />
                                {/if}
                                {by}
                                {#if entry.ipAddress}
                                    · {entry.ipAddress}
                                {/if}
                            </span>
                        </TableCell>
                        <TableCell
                            class="min-w-52 whitespace-normal {wide}"
                        >
                            <span class="flex items-center gap-2">
                                {#if entry.actorType === "api_key"}
                                    <KeyRound
                                        class="size-5 shrink-0 text-muted-foreground"
                                        aria-label="API key"
                                    />
                                {:else}
                                    <PersonAvatar
                                        name={entry.actorName ?? by}
                                        class="size-5"
                                    />
                                {/if}
                                <span
                                    class="line-clamp-1 wrap-anywhere"
                                    title={by}
                                >
                                    {by}
                                </span>
                            </span>
                        </TableCell>
                        <TableCell
                            class="font-mono text-[13px] text-muted-foreground {wide}"
                        >
                            {entry.ipAddress ?? ""}
                        </TableCell>
                        <TableCell class="text-muted-foreground">
                            <time
                                datetime={new Date(
                                    entry.createdAt,
                                ).toISOString()}
                                title={new Date(
                                    entry.createdAt,
                                ).toLocaleString()}
                            >
                                {ago(entry.createdAt, now)}
                            </time>
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
        {#if log.hasNextPage}
            <Button
                variant="ghost"
                class="mt-1 w-full"
                loading={log.isFetchingNextPage}
                onclick={() => log.fetchNextPage()}
            >
                Load older
            </Button>
        {/if}
    {/if}
</SettingsSection>
