<!-- Heads the sidebars that replace the main one: the admin area's and a project's. -->
<script lang="ts">
    import ClowderLogo from "$lib/components/clowder-logo.svelte";
    import {
        SidebarMenu,
        SidebarMenuButton,
        SidebarMenuItem,
    } from "$lib/components/ui/sidebar";

    let {
        subtitle,
        onNavigate,
    }: { subtitle: string; onNavigate: () => void } = $props();
</script>

<SidebarMenu>
    <SidebarMenuItem>
        <SidebarMenuButton
            size="lg"
            class="group-data-[collapsible=icon]:justify-center"
            tooltipContent="Back to app"
        >
            {#snippet child({ props })}
                <a
                    {...props}
                    href="/"
                    aria-label="Back to app"
                    onclick={onNavigate}
                >
                    <ClowderLogo
                        class="size-8 shrink-0 rounded-lg text-primary"
                    />
                    <span
                        class="grid flex-1 text-left text-sm leading-tight group-data-[collapsible=icon]:hidden"
                    >
                        <span class="font-semibold">Back to app</span>
                        <span class="text-xs">{subtitle}</span>
                    </span>
                </a>
            {/snippet}
        </SidebarMenuButton>
    </SidebarMenuItem>
</SidebarMenu>
