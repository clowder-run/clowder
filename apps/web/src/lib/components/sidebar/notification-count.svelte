<!-- How many notifications a sidebar item has; an icon alone, like on the collapsed rail, only has room for a dot. -->
<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import type { AppNotification } from "$lib/hooks/use-notifications.svelte";

    let {
        notifications,
        dot = false,
    }: { notifications: AppNotification[]; dot?: boolean } = $props();

    const failing = $derived(
        notifications.some(
            (notification) => notification.severity === "error",
        ),
    );
</script>

{#if notifications.length}
    {#if !dot}
        <Badge
            variant={failing ? "error" : "warning"}
            class="ms-auto tabular-nums group-data-[collapsible=icon]:hidden"
            aria-label={notifications.length === 1
                ? "1 notification"
                : `${notifications.length} notifications`}
        >
            {notifications.length}
        </Badge>
    {/if}
    <span
        class={[
            "absolute end-1 top-1 size-2 rounded-full",
            !dot && "hidden group-data-[collapsible=icon]:block",
            failing ? "bg-destructive" : "bg-warning",
        ]}
        aria-hidden="true"
    ></span>
{/if}
