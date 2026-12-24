<!-- Whether a connection's sign-in works right now, asked of its server. -->
<script lang="ts" module>
    import { orpc } from "$lib/api/orpc";

    /** Shared, so a page and its header ask the server once. */
    export const gitStatusOptions = (connectionId: string) =>
        orpc.connections.check.queryOptions({
            input: { connectionId },
            staleTime: 60_000,
        });
</script>

<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { createQuery } from "@tanstack/svelte-query";

    let { connectionId }: { connectionId: string } = $props();

    const query = createQuery(() => gitStatusOptions(connectionId));

    const statuses = {
        works: { label: "Works", variant: "success" },
        refused: { label: "Sign-in refused", variant: "error" },
        unreachable: { label: "Can't be reached", variant: "error" },
    } as const;

    const status = $derived(
        query.data
            ? statuses[query.data.status]
            : ({ label: "Unknown", variant: "secondary" } as const),
    );
</script>

<Skeleton loading={query.isPending} label="Checking the connection">
    <Badge variant={status.variant}>{status.label}</Badge>
</Skeleton>
