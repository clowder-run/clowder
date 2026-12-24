<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import AuditLogList from "$lib/components/settings/audit-log-list.svelte";
    import { createInfiniteQuery } from "@tanstack/svelte-query";

    const log = createInfiniteQuery(() =>
        orpc.admin.listAuditLogs.infiniteOptions({
            input: (cursor: number | undefined) => ({ cursor }),
            initialPageParam: undefined,
            getNextPageParam: (page) => page.nextCursor ?? undefined,
            // Whoever opens the log wants what just happened.
            staleTime: 0,
        }),
    );

    const entries = $derived(
        log.data?.pages.flatMap((page) => page.entries) ?? [],
    );
</script>

<svelte:head><title>Admin audit log / Clowder</title></svelte:head>

<div class="w-full pt-6">
    <AuditLogList {log} {entries} emptyTitle="Nothing recorded yet" />
</div>
