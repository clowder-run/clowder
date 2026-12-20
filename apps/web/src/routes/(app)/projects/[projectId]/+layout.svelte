<script lang="ts">
    import { goto } from "$app/navigation";
    import { page } from "$app/state";
    import { clusterServiceHref } from "$lib/api/hrefs";
    import { orpc } from "$lib/api/orpc";
    import { createQuery } from "@tanstack/svelte-query";
    import type { Snippet } from "svelte";

    let { children }: { children: Snippet } = $props();

    const projectId = $derived(page.params.projectId ?? "");

    const projectQuery = createQuery(() =>
        orpc.projects.getProject.queryOptions({
            input: { projectId },
            enabled: projectId.length > 0,
        }),
    );

    const project = $derived(projectQuery.data);

    // Internal projects belong to their cluster; old links land on the cluster or service view.
    $effect(() => {
        if (!project?.isInternal) return;

        const nodeId = page.url.searchParams
            .get("node")
            ?.split(":")[0];

        const target = nodeId
            ? clusterServiceHref(project.clusterId, nodeId)
            : `/clusters/${project.clusterId}`;

        void goto(target, { replaceState: true });
    });
</script>

{#if !project?.isInternal}
    {@render children()}
{/if}
