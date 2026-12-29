<script lang="ts">
    import { page } from "$app/state";
    import {
        Sidebar,
        SidebarContent,
        SidebarFooter,
        SidebarGroup,
        SidebarGroupContent,
        SidebarGroupLabel,
        SidebarHeader,
        SidebarMenu,
        SidebarMenuItem,
        SidebarRail,
        SidebarSeparator,
    } from "$lib/components/ui/sidebar";
    import { useSidebar } from "$lib/components/ui/sidebar/context.svelte";
    import Buildings from "$lib/lunicons/BuildingsIcon.svelte";
    import ChartColumn from "$lib/lunicons/BarChartIcon.svelte";
    import ClockCounterClockwise from "$lib/lunicons/HistoryIcon.svelte";
    import Gear from "$lib/lunicons/SettingsIcon.svelte";
    import Shield from "$lib/lunicons/ShieldIcon.svelte";
    import Users from "$lib/lunicons/UsersIcon.svelte";
    import BackToApp from "./back-to-app.svelte";
    import SidebarNavLink from "./sidebar-nav-link.svelte";
    import UserMenu from "./user-menu.svelte";

    const {
        user,
    }: {
        user: {
            name: string;
            email: string;
            image?: string | null;
            role?: string | null;
        };
    } = $props();

    const sidebar = useSidebar();

    const navigation = [
        { title: "Overview", href: "/admin", icon: ChartColumn },
        { title: "Users", href: "/admin/users", icon: Users },
        {
            title: "Organizations",
            href: "/admin/organizations",
            icon: Buildings,
        },
        {
            title: "Audit log",
            href: "/admin/audit",
            icon: ClockCounterClockwise,
        },
        { title: "Settings", href: "/admin/settings", icon: Gear },
    ];

    function closeNavigation() {
        sidebar.setOpenMobile(false);
    }
</script>

<Sidebar variant="inset" collapsible="icon">
    <SidebarHeader>
        <BackToApp
            subtitle="Exit admin area"
            onNavigate={closeNavigation}
        />
    </SidebarHeader>
    <SidebarContent>
        <SidebarGroup>
            <SidebarGroupLabel>Administration</SidebarGroupLabel>
            <SidebarGroupContent>
                <SidebarMenu>
                    {#each navigation as item (item.href)}
                        <SidebarNavLink
                            href={item.href}
                            icon={item.icon}
                            active={page.url.pathname === item.href}
                            tooltip={item.title}
                            onclick={closeNavigation}
                        >
                            {item.title}
                        </SidebarNavLink>
                    {/each}
                </SidebarMenu>
            </SidebarGroupContent>
        </SidebarGroup>
    </SidebarContent>
    <SidebarSeparator />
    <SidebarFooter>
        <p
            class="flex items-center gap-2 px-2 text-xs font-medium text-destructive-foreground group-data-[collapsible=icon]:hidden"
        >
            <Shield class="size-4" aria-hidden="true" />Admin mode
        </p>
        <SidebarMenu>
            <SidebarMenuItem><UserMenu {user} /></SidebarMenuItem>
        </SidebarMenu>
    </SidebarFooter>
    <SidebarRail />
</Sidebar>
