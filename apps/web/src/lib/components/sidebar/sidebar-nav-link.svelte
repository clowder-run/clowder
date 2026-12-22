<script lang="ts">
    import {
        SidebarMenuButton,
        SidebarMenuItem,
    } from "$lib/components/ui/sidebar";
    import type { AppNotification } from "$lib/hooks/use-notifications.svelte";
    import type { Component, Snippet } from "svelte";
    import NotificationCount from "./notification-count.svelte";

    let {
        href,
        title,
        icon,
        active,
        current = active,
        tooltip,
        notifications = [],
        onclick,
        children,
    }: {
        href: string;
        title?: string;
        icon?: Component<{
            weight?: "fill";
            "aria-hidden"?: "true";
        }>;
        active: boolean;
        current?: boolean;
        tooltip?: string;
        /** What needs attention there, shown as a count. */
        notifications?: AppNotification[];
        onclick?: (event: MouseEvent) => void;
        children: Snippet;
    } = $props();
</script>

<SidebarMenuItem>
    <SidebarMenuButton isActive={active} tooltipContent={tooltip}>
        {#snippet child({ props })}
            <a
                {...props}
                {href}
                {title}
                {onclick}
                aria-current={current ? "page" : undefined}
            >
                {#if icon}
                    {@const Icon = icon}
                    <Icon
                        aria-hidden="true"
                        weight={active ? "fill" : undefined}
                    />
                {/if}
                <span>{@render children()}</span>
                <NotificationCount {notifications} />
            </a>
        {/snippet}
    </SidebarMenuButton>
</SidebarMenuItem>
