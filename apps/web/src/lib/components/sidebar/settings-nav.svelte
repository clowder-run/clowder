<script lang="ts">
    import { page } from "$app/state";
    import {
        activeSection,
        sectionParser,
        settingsGroups,
    } from "$lib/components/settings/settings-sections";
    import {
        Collapsible,
        CollapsibleContent,
        CollapsibleTrigger,
    } from "$lib/components/ui/collapsible";
    import {
        SidebarMenuButton,
        SidebarMenuItem,
        SidebarMenuSub,
        SidebarMenuSubButton,
        SidebarMenuSubItem,
    } from "$lib/components/ui/sidebar";
    import { sidebarMenuButtonVariants } from "$lib/components/ui/sidebar/sidebar-menu-button.svelte";
    import { useSidebar } from "$lib/components/ui/sidebar/context.svelte";
    import { revealInScroller } from "$lib/reveal-in-scroller";
    import { useQueryState } from "nuqs-svelte";
    import ChevronDown from "phosphor-svelte/lib/CaretDownIcon";
    import Settings from "phosphor-svelte/lib/GearSixIcon";

    const {
        organization,
        instanceAdmin,
        onNavigate,
    }: {
        organization: { name: string; role: string } | undefined;
        instanceAdmin: boolean;
        onNavigate: () => void;
    } = $props();

    const sidebar = useSidebar();

    const groups = $derived(
        settingsGroups(organization, instanceAdmin),
    );

    const section = useQueryState("section", sectionParser);

    const onSettings = $derived(page.url.pathname === "/settings");

    const current = $derived(
        onSettings ? activeSection(groups, section.current) : null,
    );

    // Disclosure is local UI state; opening settings expands it again.
    let open = $derived(onSettings);
</script>

<SidebarMenuItem>
    <Collapsible bind:open>
        {#if sidebar.state === "collapsed" && !sidebar.isMobile}
            <SidebarMenuButton
                isActive={onSettings}
                tooltipContent="Settings"
                aria-label="Expand Settings navigation"
                onclick={() => {
                    sidebar.setOpen(true);
                    open = true;
                }}
            >
                <Settings
                    aria-hidden="true"
                    weight={onSettings ? "fill" : undefined}
                />
            </SidebarMenuButton>
        {:else}
            <CollapsibleTrigger
                class={sidebarMenuButtonVariants()}
                data-active={onSettings ? true : undefined}
                title="Settings"
            >
                <Settings
                    aria-hidden="true"
                    weight={onSettings ? "fill" : undefined}
                />
                <span>Settings</span>
                <ChevronDown
                    aria-hidden="true"
                    class={[
                        "ml-auto size-4 transition-transform motion-reduce:transition-none group-data-[collapsible=icon]:hidden",
                        !open && "-rotate-90",
                    ]}
                />
            </CollapsibleTrigger>
        {/if}
        <CollapsibleContent>
            <SidebarMenuSub>
                {#each groups as group}
                    <li
                        class="truncate px-2 pt-2 text-xs font-medium text-sidebar-foreground/70 first:pt-1"
                    >
                        {group.label}
                    </li>
                    {#each group.items as item (item.value)}
                        {@const Icon = item.icon}
                        <SidebarMenuSubItem>
                            <SidebarMenuSubButton
                                href="/settings?section={item.value}"
                                isActive={current === item.value}
                                aria-current={current === item.value
                                    ? "page"
                                    : undefined}
                                onclick={onNavigate}
                                {@attach current === item.value &&
                                    revealInScroller}
                            >
                                <Icon
                                    weight={current === item.value
                                        ? "fill"
                                        : undefined}
                                />
                                <span>{item.label}</span>
                            </SidebarMenuSubButton>
                        </SidebarMenuSubItem>
                    {/each}
                {/each}
            </SidebarMenuSub>
        </CollapsibleContent>
    </Collapsible>
</SidebarMenuItem>
