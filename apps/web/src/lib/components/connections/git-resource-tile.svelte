<!-- A resource's logo, from the same overviews Home and the projects page draw. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import ResourceTile from "$lib/components/projects/resource-tile.svelte";
    import { createQuery } from "@tanstack/svelte-query";
    import type { GitResource } from "./git";

    let {
        resource,
        as,
    }: {
        resource: Pick<GitResource, "id" | "name" | "type">;
        as?: "li" | "span";
    } = $props();

    const query = createQuery(() =>
        orpc.projects.listProjectOverviews.queryOptions(),
    );

    const known = $derived(
        query.data
            ?.flatMap(({ resources }) => resources)
            .find(({ id }) => id === resource.id),
    );
</script>

<ResourceTile
    {as}
    size="sm"
    resource={known ?? {
        ...resource,
        icon: null,
        image: null,
        status: null,
    }}
/>
