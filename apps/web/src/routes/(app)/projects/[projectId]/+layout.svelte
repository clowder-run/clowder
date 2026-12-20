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

    const preservedParams = [
        "tab",
        "deployment",
        "logStart",
        "logEnd",
        "details",
        "formatted",
    ] as const;

    // Internal projects belong to their cluster; old links land on the cluster or service view.
    $effect(() => {
        if (!project?.isInternal) return;

        const nodeId = page.url.searchParams
            .get("node")
            ?.split(":")[0];

        if (!nodeId) {
            void goto(`/clusters/${project.clusterId}`, {
                replaceState: true,
            });

            return;
        }

        const params = new URLSearchParams();

        for (const key of preservedParams) {
            const value = page.url.searchParams.get(key);

            if (value !== null) params.set(key, value);
        }

        const query = params.toString();
        const base = clusterServiceHref(project.clusterId, nodeId);

        void goto(query ? `${base}?${query}` : base, {
            replaceState: true,
        });
    });
</script>

{#if !project?.isInternal}
    {@render children()}
{/if}
