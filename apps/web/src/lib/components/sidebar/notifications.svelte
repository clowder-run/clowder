<!-- What needs attention across the organization. Notifications move to Resolved once the problem is fixed. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import {
        Popover,
        PopoverPopup,
        PopoverTrigger,
    } from "$lib/components/ui/popover";
    import { useSidebar } from "$lib/components/ui/sidebar/context.svelte";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        Tabs,
        TabsList,
        TabsPanel,
        TabsTab,
    } from "$lib/components/ui/tabs";
    import { toastManager } from "$lib/components/ui/toast";
    import { groupByDay } from "$lib/deployments/list";
    import { ago } from "$lib/format";
    import {
        type useNotifications,
        useResolvedProblems,
    } from "$lib/hooks/use-notifications.svelte";
    import Bell from "$lib/lunicons/BellIcon.svelte";
    import Refresh from "$lib/lunicons/RefreshIcon.svelte";
    import Logs from "$lib/lunicons/ScrollIcon.svelte";
    import Server from "$lib/lunicons/ServerIcon.svelte";
    import Settings from "$lib/lunicons/SettingsIcon.svelte";
    import type { AppNotification } from "$lib/notifications";
    import { createMutation } from "@tanstack/svelte-query";
    import { onMount } from "svelte";
    import NotificationCount from "./notification-count.svelte";
    import NotificationIcon from "./notification-icon.svelte";

    let { list }: { list: ReturnType<typeof useNotifications> } =
        $props();

    const sidebar = useSidebar();

    let open = $state(false);

    let tab = $state("now");

    let ready = $state(false);

    let now = $state(Date.now());

    onMount(() => {
        ready = true;
    });

    const notifications = $derived(list.all);

    const resolved = useResolvedProblems(
        () => open && tab === "resolved",
    );

    const refresh = () =>
        queryClient.invalidateQueries({
            queryKey: orpc.projects.listFailedResources.key(),
        });

    const retry = createMutation(() =>
        orpc.resources.deploy.mutationOptions({
            onSuccess: async () => {
                void queryClient.invalidateQueries({
                    queryKey: orpc.cluster.listAllDeployments.key(),
                });
                void queryClient.invalidateQueries({
                    queryKey: orpc.resources.key(),
                });
                await refresh();
            },
            onError: (error) => {
                void refresh();
                toastManager.add({
                    type: "error",
                    title: "Couldn't deploy again",
                    description: error.message,
                });
            },
        }),
    );

    function close() {
        open = false;
        sidebar.setOpenMobile(false);
    }

    const placeholder: AppNotification = {
        id: "placeholder",
        severity: "warning",
        title: "Cluster is degraded",
        cause: "A machine is down",
        place: null,
        icon: null,
        subject: "cluster",
        href: "",
        at: null,
        parentId: null,
        retry: null,
        link: null,
    };
</script>

{#snippet row(notification: AppNotification, parent = false)}
    <div
        class="relative flex gap-2.5 rounded-md p-2 text-sm has-[a[href]]:hover:bg-accent"
    >
        {#if parent}
            <!-- Starts at the icon; each problem below continues it. Solid, so overlaps don't show. -->
            <span
                class="absolute start-6 top-10 bottom-0 w-px bg-(color:--branch)"
                aria-hidden="true"
            ></span>
        {/if}
        <NotificationIcon
            icon={notification.icon}
            subject={notification.subject}
            state={notification.severity}
        />
        <div class="min-w-0 flex-1">
            <div class="flex gap-2">
                <!-- Without an href it's plain text. -->
                <a
                    href={notification.href}
                    onclick={notification.href ? close : undefined}
                    class="min-w-0 flex-1 rounded-sm font-medium wrap-anywhere outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring"
                >
                    {notification.title}
                </a>
                {#if notification.at}
                    <span
                        class="shrink-0 text-xs/5 text-muted-foreground"
                    >
                        {ago(notification.at, now)}
                    </span>
                {/if}
            </div>
            {#if notification.cause}
                <p
                    class="text-xs/5 whitespace-pre-line wrap-anywhere"
                >
                    {notification.cause}
                </p>
            {/if}
            {#if notification.place}
                <p
                    class="text-xs/5 text-muted-foreground wrap-anywhere"
                >
                    {notification.place}
                </p>
            {/if}
            {#if notification.retry || notification.link}
                <div class="relative z-10 mt-2 flex w-fit gap-1.5">
                    {#if notification.retry}
                        {@const target = notification.retry}
                        <Button
                            variant="outline"
                            size="xs"
                            loading={retry.isPending &&
                                retry.variables.resourceId ===
                                    target.resourceId}
                            disabled={retry.isPending}
                            onclick={() =>
                                retry.mutate({
                                    ...target,
                                    // A redeploy never commits edits to Git.
                                    commit: false,
                                })}
                        >
                            <Refresh aria-hidden="true" />
                            Deploy again
                        </Button>
                    {/if}
                    {#if notification.link}
                        <Button
                            variant="outline"
                            size="xs"
                            href={notification.link.href}
                            onclick={close}
                        >
                            {#if notification.subject === "cluster"}
                                <Server aria-hidden="true" />
                            {:else}
                                <Logs aria-hidden="true" />
                            {/if}
                            {notification.link.label}
                        </Button>
                    {/if}
                </div>
            {/if}
        </div>
    </div>
{/snippet}

{#snippet loading(label: string)}
    <Skeleton loading {label}>
        {@render row(placeholder)}
    </Skeleton>
{/snippet}

<Popover
    bind:open={
        () => open,
        (next) => {
            open = next;
            now = Date.now();
            tab = "now";

            // An edit made since the last check hides the retry; the server refuses it anyway.
            if (next) void refresh();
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
        class="w-88 max-w-[calc(100vw-2rem)] [--branch:color-mix(in_srgb,var(--foreground)_16%,var(--popover))]"
        side={sidebar.isMobile ? "bottom" : "right"}
        align={sidebar.isMobile ? "end" : "start"}
        aria-label="Notifications"
    >
        <Tabs
            value={tab}
            onValueChange={(value) => (tab = String(value))}
            class="-m-4"
        >
            <div
                class="sticky -top-4 z-20 flex items-center justify-between rounded-t-lg border-b bg-popover px-2"
            >
                <TabsList variant="underline">
                    <TabsTab value="now">
                        Now
                        {#if notifications.length}
                            <span
                                class="text-muted-foreground tabular-nums"
                            >
                                {notifications.length}
                            </span>
                        {/if}
                    </TabsTab>
                    <TabsTab value="resolved">Resolved</TabsTab>
                </TabsList>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    href="/notifications"
                    title="Notification channels"
                    aria-label="Notification channels"
                    onclick={close}
                >
                    <Settings aria-hidden="true" />
                </Button>
            </div>
            <TabsPanel value="now" class="px-2 pb-2">
                {#if notifications.length}
                    <ul>
                        {#each notifications.filter((item) => !item.parentId) as notification (notification.id)}
                            {@const children = notifications.filter(
                                (item) =>
                                    item.parentId === notification.id,
                            )}
                            <li>
                                {@render row(
                                    notification,
                                    children.length > 0,
                                )}
                                {#if children.length}
                                    <ul>
                                        {#each children as child, index (child.id)}
                                            <li
                                                class="relative ps-10"
                                            >
                                                <span
                                                    class="absolute start-6 top-0 h-6 w-6 rounded-es-[10px] border-s border-b border-(color:--branch)"
                                                    aria-hidden="true"
                                                ></span>
                                                {#if index < children.length - 1}
                                                    <span
                                                        class="absolute start-6 top-3 bottom-0 w-px bg-(color:--branch)"
                                                        aria-hidden="true"
                                                    ></span>
                                                {/if}
                                                {@render row(child)}
                                            </li>
                                        {/each}
                                    </ul>
                                {/if}
                            </li>
                        {/each}
                    </ul>
                {:else if list.pending}
                    {@render loading("Checking for notifications")}
                {:else if !list.incomplete}
                    <p class="p-2 text-sm text-muted-foreground">
                        Nothing needs your attention.
                    </p>
                {/if}
                {#if list.incomplete}
                    <p class="p-2 text-sm text-muted-foreground">
                        Some checks failed, so notifications may be
                        missing.
                    </p>
                {/if}
            </TabsPanel>
            <TabsPanel value="resolved" class="px-2 pb-2">
                {#if resolved.pending}
                    {@render loading("Loading resolved problems")}
                {:else}
                    {#each groupByDay(resolved.all, now) as day (day.name)}
                        <h3
                            class="px-2 pt-2 text-xs text-muted-foreground"
                        >
                            {day.name}
                        </h3>
                        <ul>
                            {#each day.items as item (item.id)}
                                <li>
                                    <a
                                        href={item.href}
                                        onclick={item.href
                                            ? close
                                            : undefined}
                                        class="flex gap-2.5 rounded-md p-2 text-sm outline-none focus-visible:ring-2 [&[href]]:hover:bg-accent focus-visible:ring-ring"
                                    >
                                        <NotificationIcon
                                            icon={item.icon}
                                            subject={item.subject}
                                            state="resolved"
                                        />
                                        <span class="min-w-0 flex-1">
                                            <span
                                                class="block font-medium wrap-anywhere"
                                            >
                                                {item.title}
                                            </span>
                                            <span
                                                class="block text-xs/5 text-muted-foreground wrap-anywhere"
                                            >
                                                {item.detail}
                                            </span>
                                        </span>
                                        <span
                                            class="shrink-0 text-xs/5 text-muted-foreground tabular-nums"
                                        >
                                            {item.createdAt.toLocaleTimeString(
                                                undefined,
                                                {
                                                    hour: "2-digit",
                                                    minute: "2-digit",
                                                },
                                            )}
                                        </span>
                                    </a>
                                </li>
                            {/each}
                        </ul>
                    {:else}
                        {#if !resolved.incomplete}
                            <p
                                class="p-2 text-sm text-muted-foreground"
                            >
                                Nothing was resolved in the last 30
                                days.
                            </p>
                        {/if}
                    {/each}
                    {#if resolved.incomplete}
                        <p class="p-2 text-sm text-muted-foreground">
                            Resolved problems couldn't be loaded, so
                            some may be missing.
                        </p>
                    {/if}
                {/if}
            </TabsPanel>
        </Tabs>
    </PopoverPopup>
</Popover>
