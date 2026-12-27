<script lang="ts">
    import { page } from "$app/state";
    import { orpc } from "$lib/api/orpc";
    import { buttonVariants } from "$lib/components/ui/button";
    import {
        Menu,
        MenuGroup,
        MenuGroupLabel,
        MenuLinkItem,
        MenuPopup,
        MenuSeparator,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import ChevronDown from "$lib/lunicons/ChevronDownIcon.svelte";
    import FolderOpen from "$lib/lunicons/FolderOpenIcon.svelte";
    import { createQuery } from "@tanstack/svelte-query";
    import { watch } from "runed";

    const projectId = $derived(page.params.projectId ?? "");

    // Switching projects keeps you on the same view.
    const view = $derived(
        page.route.id === "/(app)/projects/[projectId]/metrics"
            ? "metrics"
            : "canvas",
    );

    const projectsQuery = createQuery(() =>
        orpc.projects.listProjects.queryOptions(),
    );

    const project = $derived(
        projectsQuery.data?.find(
            (candidate) => candidate.id === projectId,
        ),
    );

    let open = $state(false);

    // Link items don't close the menu and SPA navigation keeps it mounted.
    watch(
        () => page.url.pathname,
        () => {
            open = false;
        },
    );
</script>

<Menu bind:open>
    <MenuTrigger
        class={buttonVariants({
            variant: "ghost",
            size: "sm",
            class: "-ms-2 min-w-0 shrink gap-1.5 font-medium data-popup-open:bg-accent",
        })}
        aria-label="Switch project"
    >
        <span class="truncate">
            {project?.name ?? "Project"}
        </span>
        <ChevronDown
            class="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
        />
    </MenuTrigger>
    <MenuPopup align="start" class="min-w-56">
        <MenuGroup>
            <MenuGroupLabel>Projects</MenuGroupLabel>
            {#each projectsQuery.data ?? [] as candidate (candidate.id)}
                <MenuLinkItem href="/projects/{candidate.id}/{view}">
                    <span class="min-w-0 flex-1 truncate">
                        {candidate.name}
                    </span>
                    {#if candidate.id === projectId}
                        <Check
                            class="size-4"
                            aria-label="Current project"
                        />
                    {/if}
                </MenuLinkItem>
            {/each}
        </MenuGroup>
        <MenuSeparator />
        <MenuLinkItem href="/projects">
            <FolderOpen aria-hidden="true" />
            All projects
        </MenuLinkItem>
    </MenuPopup>
</Menu>
