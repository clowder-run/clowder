<!-- Opens the search palette. -->
<script lang="ts">
    import { Kbd, KbdGroup } from "$lib/components/ui/kbd";
    import {
        SidebarMenuButton,
        SidebarMenuItem,
    } from "$lib/components/ui/sidebar";
    import Search from "phosphor-svelte/lib/MagnifyingGlassIcon";
    import { parseAsBoolean, useQueryState } from "nuqs-svelte";
    import { useModKey } from "$lib/hooks/use-mod-key.svelte";

    const modKey = useModKey();

    const open = useQueryState(
        "palette",
        parseAsBoolean.withDefault(false),
    );
</script>

<SidebarMenuItem>
    <SidebarMenuButton
        aria-label="Search"
        tooltipContent="Search ({modKey.current} K)"
        onclick={() => void open.set(true)}
    >
        <Search aria-hidden="true" />
        <span class="group-data-[collapsible=icon]:hidden">
            Search
        </span>
        <KbdGroup
            class="ms-auto group-data-[collapsible=icon]:hidden max-md:hidden"
        >
            <Kbd>{modKey.current}</Kbd>
            <Kbd>K</Kbd>
        </KbdGroup>
    </SidebarMenuButton>
</SidebarMenuItem>
