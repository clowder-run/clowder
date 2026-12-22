<!-- What needs attention across the organization. Notifications clear themselves once the problem is fixed. -->
<script lang="ts">
    import { buttonVariants } from "$lib/components/ui/button";
    import {
        Popover,
        PopoverPopup,
        PopoverTitle,
        PopoverTrigger,
    } from "$lib/components/ui/popover";
    import { useSidebar } from "$lib/components/ui/sidebar/context.svelte";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { ago } from "$lib/format";
    import type {
        AppNotification,
        useNotifications,
    } from "$lib/hooks/use-notifications.svelte";
    import Bell from "phosphor-svelte/lib/BellIcon";
    import Warning from "phosphor-svelte/lib/WarningIcon";
    import XCircle from "phosphor-svelte/lib/XCircleIcon";
    import { onMount } from "svelte";
    import NotificationCount from "./notification-count.svelte";

    let { list }: { list: ReturnType<typeof useNotifications> } =
        $props();

    const sidebar = useSidebar();

    let open = $state(false);

    let ready = $state(false);

    let now = $state(Date.now());

    onMount(() => {
        ready = true;
    });

    // Clusters lead because they often explain the failed deployments.
    const notifications = $derived([
        ...list.clusters,
        ...list.deployments,
    ]);

    function close() {
        open = false;
        sidebar.setOpenMobile(false);
    }
</script>

{#snippet row(notification: AppNotification)}
    {@const Icon =
        notification.severity === "error" ? XCircle : Warning}
    <Icon
        class={[
            "mt-0.5 size-4 shrink-0",
            notification.severity === "error"
                ? "text-destructive-foreground"
                : "text-warning-foreground",
        ]}
        aria-hidden="true"
    />
    <span class="min-w-0 flex-1">
        <span class="block font-medium wrap-anywhere">
            {notification.title}
        </span>
        <span
            class="block text-xs text-muted-foreground wrap-anywhere"
        >
            {notification.detail}
        </span>
    </span>
    {#if notification.at}
        <span class="shrink-0 text-xs text-muted-foreground">
            {ago(notification.at, now)}
        </span>
    {/if}
{/snippet}

<Popover
    bind:open={
        () => open,
        (next) => {
            open = next;
            now = Date.now();
        }
    }
>
    <PopoverTrigger
        class={buttonVariants({
            variant: "ghost",
            size: "icon-sm",
            class: "relative shrink-0 group-data-[collapsible=icon]:size-8!",
        })}
        disabled={!ready}
        title="Notifications"
        aria-label={notifications.length
            ? `Notifications, ${notifications.length}`
            : "Notifications"}
    >
        <Bell class="size-[18px]" aria-hidden="true" />
        <NotificationCount {notifications} dot />
    </PopoverTrigger>
    <PopoverPopup
        class="w-88 max-w-[calc(100vw-2rem)]"
        side={sidebar.isMobile ? "bottom" : "right"}
        align={sidebar.isMobile ? "end" : "start"}
    >
        <PopoverTitle class="text-sm">Notifications</PopoverTitle>
        {#if notifications.length}
            <ul class="-mx-2 mt-2 -mb-2">
                {#each notifications as notification (notification.id)}
                    <li>
                        <a
                            href={notification.href}
                            onclick={close}
                            class="flex gap-2.5 rounded-md p-2 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                        >
                            {@render row(notification)}
                        </a>
                    </li>
                {/each}
            </ul>
        {:else if list.pending}
            <Skeleton
                loading
                label="Checking for notifications"
                class="mt-4"
            >
                <div class="flex gap-2.5 text-sm">
                    {@render row({
                        id: "placeholder",
                        severity: "warning",
                        title: "Cluster is degraded",
                        detail: "A machine is down",
                        href: "",
                        at: null,
                    })}
                </div>
            </Skeleton>
        {:else if !list.incomplete}
            <p class="mt-3 text-sm text-muted-foreground">
                Nothing needs your attention.
            </p>
        {/if}
        {#if list.incomplete}
            <p class="mt-3 text-sm text-muted-foreground">
                Some checks failed, so notifications may be missing.
            </p>
        {/if}
    </PopoverPopup>
</Popover>
