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
        SidebarRail,
        SidebarSeparator,
    } from "$lib/components/ui/sidebar";
    import { useSidebar } from "$lib/components/ui/sidebar/context.svelte";
    import { useNotifications } from "$lib/hooks/use-notifications.svelte";
    import Shield from "phosphor-svelte/lib/ShieldCheckIcon";
    import Notifications from "./notifications.svelte";
    import OrgSwitcher from "./org-switcher.svelte";
    import ObservabilityNav from "./observability-nav.svelte";
    import SettingsNav from "./settings-nav.svelte";
    import SidebarAppFooter from "./sidebar-footer.svelte";
    import SidebarNavLink from "./sidebar-nav-link.svelte";
    import SearchButton from "$lib/components/search/search-button.svelte";
    import {
        configSections,
        isSectionActive,
        mainSections,
    } from "./nav-sections";

    let {
        variant = "inset",
        user,
        organizations,
        activeOrganizationId,
    }: {
        variant?: "sidebar" | "floating" | "inset";
        user: {
            name: string;
            email: string;
            image?: string | null;
            role?: string | null;
        };
        organizations: {
            id: string;
            name: string;
            slug: string;
            role: string;
        }[];
        activeOrganizationId?: string | null;
    } = $props();

    const sidebar = useSidebar();

    const notifications = useNotifications();

    const notificationsBySection = $derived(
        new Map([
            ["/deployments", notifications.deployments],
            ["/clusters", notifications.clusters],
        ]),
    );

    function closeNavigation() {
        sidebar.setOpenMobile(false);
    }

    const pathname = $derived(page.url.pathname);

    const isAdmin = $derived(user.role === "admin");

    const activeOrganization = $derived(
        organizations.find(
            (organization) =>
                organization.id === activeOrganizationId,
        ),
    );
</script>

<Sidebar {variant} collapsible="icon">
    <SidebarHeader>
        <div
            class="flex items-center gap-1 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:items-start"
        >
            <div class="min-w-0 flex-1">
                <OrgSwitcher
                    {organizations}
                    {activeOrganizationId}
                    onNavigate={closeNavigation}
                />
            </div>
            <Notifications list={notifications} />
        </div>
        <SidebarMenu>
            <SearchButton />
        </SidebarMenu>
    </SidebarHeader>
    <SidebarContent class="overflow-x-hidden">
        <SidebarGroup>
            <SidebarGroupLabel>Main</SidebarGroupLabel>
            <SidebarGroupContent>
                <SidebarMenu>
                    {#each mainSections as link (link.url)}
                        <SidebarNavLink
                            href={link.url}
                            title={link.title}
                            icon={link.icon}
                            active={isSectionActive(
                                link.url,
                                pathname,
                            )}
                            current={pathname === link.url}
                            notifications={notificationsBySection.get(
                                link.url,
                            )}
                            onclick={closeNavigation}
                        >
                            {link.title}
                        </SidebarNavLink>
                    {/each}
                    <ObservabilityNav onNavigate={closeNavigation} />
                </SidebarMenu>
            </SidebarGroupContent>
        </SidebarGroup>
        <SidebarSeparator />
        <SidebarGroup>
            <SidebarGroupLabel>Configuration</SidebarGroupLabel>
            <SidebarGroupContent>
                <SidebarMenu>
                    {#each configSections as link (link.url)}
                        <SidebarNavLink
                            href={link.url}
                            title={link.title}
                            icon={link.icon}
                            active={isSectionActive(
                                link.url,
                                pathname,
                            )}
                            current={pathname === link.url}
                            notifications={notificationsBySection.get(
                                link.url,
                            )}
                            onclick={closeNavigation}
                        >
                            {link.title}
                        </SidebarNavLink>
                    {/each}
                    <SettingsNav
                        organization={activeOrganization}
                        instanceAdmin={isAdmin}
                        onNavigate={closeNavigation}
                    />
                </SidebarMenu>
            </SidebarGroupContent>
        </SidebarGroup>
        {#if isAdmin}
            <SidebarSeparator />
            <SidebarGroup>
                <SidebarGroupLabel>Admin</SidebarGroupLabel>
                <SidebarGroupContent>
                    <SidebarMenu>
                        <SidebarNavLink
                            href="/admin"
                            title="Admin"
                            icon={Shield}
                            active={pathname.startsWith("/admin")}
                            current={pathname === "/admin"}
                            onclick={closeNavigation}
                        >
                            Admin
                        </SidebarNavLink>
                    </SidebarMenu>
                </SidebarGroupContent>
            </SidebarGroup>
        {/if}
    </SidebarContent>
    <SidebarFooter>
        <SidebarAppFooter {user} />
    </SidebarFooter>
    <SidebarRail />
</Sidebar>
