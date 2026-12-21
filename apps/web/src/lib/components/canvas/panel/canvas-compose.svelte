<script lang="ts">
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import CodeEditor from "$lib/components/shared/code-editor.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import { Checkbox } from "$lib/components/ui/checkbox";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { createQuery } from "@tanstack/svelte-query";
    import { parseAsBoolean, useQueryState } from "nuqs-svelte";
    import type { EditorView } from "@codemirror/view";
    import type { CanvasResource } from "../graph";
    import EditorImageSizes from "./editor-image-sizes.svelte";

    let {
        resource,
        clusterId,
    }: { resource: CanvasResource; clusterId: string } = $props();

    const input = $derived({
        projectId: resource.projectId,
        resourceId: resource.id,
    });

    const resourceQuery = createQuery(() =>
        orpc.resources.getResource.queryOptions({ input }),
    );

    const projectQuery = createQuery(() =>
        orpc.projects.getProject.queryOptions({
            input: { projectId: resource.projectId },
        }),
    );

    // Until the project loads, nothing is editable, so a managed resource never flashes its edit controls.
    const readOnly = $derived(
        resource.imported ||
            !projectQuery.isSuccess ||
            projectQuery.data.managedResourceId === resource.id,
    );

    const details = $derived(resourceQuery.data);

    // Kubernetes manifests: no Compose formatting, and no sidecar to size images.
    const manifests = $derived(resource.type === "manifests");

    const kind = $derived(manifests ? "manifests" : "Compose file");

    const formatted = useQueryState(
        "formatted",
        parseAsBoolean
            .withDefault(false)
            .withOptions({ shallow: true, scroll: false }),
    );

    // Rendered from the saved draft, so unsaved edits are not in it.
    const formattedQuery = createQuery(() =>
        orpc.resources.getFormattedCompose.queryOptions({
            input,
            enabled: formatted.current && !manifests,
            staleTime: 0,
            retry: false,
        }),
    );

    let view = $state<EditorView>();

    // An imported workload has no draft: it shows the snapshot taken when it was imported.
    const saved = $derived(
        (resource.imported ? details?.spec : details?.draftSpec) ??
            "",
    );

    // Follows the saved draft until edited; saving resets it.
    let compose = $derived(saved);

    let saving = $state(false);

    let error = $state("");

    async function save() {
        if (!details) return;

        saving = true;
        error = "";

        try {
            const updated = await client.resources.updateComposeSpec({
                ...input,
                spec: compose,
                expectedSpec: details.draftSpec,
                expectedSource: details.gitSource
                    ? {
                          connectionId: details.gitConnectionId,
                          ...details.gitSource,
                      }
                    : null,
            });

            queryClient.setQueryData(
                orpc.resources.getResource.queryKey({ input }),
                updated,
            );
            await queryClient.invalidateQueries({
                queryKey: orpc.resources.getProjectGraph.key(),
            });
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : `Unable to update the ${kind}.`;
        } finally {
            saving = false;
        }
    }
</script>

{#snippet loading(label: string)}
    <Skeleton loading count={8} {label} class="px-3 py-4">
        <div class="h-6 font-mono text-sm">services:</div>
    </Skeleton>
{/snippet}

<div class="flex h-full flex-col">
    <!-- The log table's column header; fixed height, so it does not jump when Save hides. -->
    <div
        class="flex h-10 shrink-0 items-center gap-3 border-b pr-2 pl-6 text-xs font-medium"
    >
        <p class="min-w-0 flex-1 truncate">
            <!-- An app source's Compose file is Clowder's, not the Dockerfile or directory it builds. -->
            {details?.gitSource && !details.gitSource.app
                ? details.gitSource.path
                : manifests
                  ? "manifests.yaml"
                  : "compose.yaml"}
        </p>
        {#if !manifests}
            <label class="flex cursor-pointer items-center gap-2">
                <Checkbox
                    checked={formatted.current}
                    onCheckedChange={(next) =>
                        void formatted.set(next)}
                />
                Formatted
            </label>
        {/if}
        <!-- Disabled rather than hidden in formatted view, so the header does not shift. -->
        {#if !readOnly}
            <Button
                size="xs"
                loading={saving}
                disabled={saving ||
                    formatted.current ||
                    compose === details?.draftSpec}
                onclick={save}
            >
                Save draft
            </Button>
        {/if}
    </div>

    {#if error}
        <Alert
            variant="error"
            class="rounded-none border-x-0 border-t-0"
        >
            <AlertDescription>{error}</AlertDescription>
        </Alert>
    {/if}

    {#if resourceQuery.isPending}
        {@render loading(`Loading the ${kind}`)}
    {:else if resourceQuery.isError}
        <Alert
            variant="error"
            class="rounded-none border-x-0 border-t-0"
        >
            <AlertDescription>
                Unable to load the {kind}: {resourceQuery.error
                    .message}
            </AlertDescription>
        </Alert>
    {:else if manifests || !formatted.current}
        <div class="compose min-h-0 flex-1">
            <CodeEditor
                bind:value={compose}
                bind:view
                label={manifests
                    ? "Kubernetes manifests YAML"
                    : undefined}
                readOnly={readOnly || saving}
            />
            <!-- Nodes' pulled images need `list nodes` on Kubernetes, so manifests get registry sizes. -->
            <EditorImageSizes
                {view}
                text={saved}
                clusterId={manifests ? "" : clusterId}
                projectId={resource.projectId}
            />
        </div>
    {:else if formattedQuery.isPending}
        {@render loading("Loading formatted Compose")}
    {:else if formattedQuery.isError}
        <Alert
            variant="error"
            class="rounded-none border-x-0 border-t-0"
        >
            <AlertDescription>
                Unable to format the Compose file: {formattedQuery
                    .error.message}
            </AlertDescription>
        </Alert>
    {:else}
        <div class="compose min-h-0 flex-1">
            <CodeEditor
                value={formattedQuery.data.yaml}
                readOnly
                bind:view
            />
            <EditorImageSizes
                {view}
                text={formattedQuery.data.yaml}
                {clusterId}
                projectId={resource.projectId}
            />
        </div>
    {/if}
</div>

<style>
    /* Fill the panel instead of the editor's default 22-32rem box. */
    .compose > :global(div),
    .compose :global(.cm-editor) {
        height: 100%;
    }

    .compose :global(.cm-scroller) {
        min-height: 0;
        max-height: none;
    }
</style>
