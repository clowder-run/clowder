<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import { Input } from "$lib/components/ui/input";
    import { getCanvasActions } from "../../context";
    import type { CanvasResource } from "../../graph";
    import SettingsTitle from "./settings-title.svelte";

    let {
        resource,
        isBucket,
        isInternal,
        shows,
    }: {
        resource: CanvasResource;
        isBucket: boolean;
        isInternal: boolean;
        shows: (...words: string[]) => boolean;
    } = $props();

    const actions = getCanvasActions();

    // The name being typed after Rename; null when not editing.
    let draft = $state<string | null>(null);

    // Shown until the rename is saved and refetched, so the old name doesn't flash back.
    let saving = $state<string | null>(null);

    function commit() {
        const name = draft?.trim();

        draft = null;

        if (!name) return;

        saving = name;
        void actions
            .rename(resource.id, name)
            .finally(() => (saving = null));
    }
</script>

<div>
    <SettingsTitle text={"Name"} />
    {#if draft === null}
        <div
            class="mt-3 flex items-center gap-3 rounded-md bg-muted/60 px-4 py-3"
        >
            <span class="min-w-0 flex-1 truncate">
                {saving ?? resource.name}
            </span>
            <Button
                size="sm"
                variant="outline"
                onclick={() => (draft = resource.name)}
            >
                Rename
            </Button>
        </div>
    {:else}
        <form
            class="mt-3 flex items-center gap-2"
            onsubmit={(event) => {
                event.preventDefault();
                commit();
            }}
        >
            <Input
                bind:value={draft}
                aria-label="Resource name"
                maxlength={100}
                autofocus
                onkeydown={(event: KeyboardEvent) => {
                    if (event.key !== "Escape") return;
                    // Kept from the panel, whose Escape closes it.
                    event.stopPropagation();
                    draft = null;
                }}
            />
            <Button type="submit" disabled={!draft.trim()}>
                Save
            </Button>
        </form>
    {/if}
</div>
<div>
    <SettingsTitle
        text={"Icon"}
        description={"Shown on the canvas and in the sidebar."}
    />
    <div class="mt-3 flex flex-wrap gap-2">
        <Button
            variant="outline"
            onclick={() => actions.edit("icon-upload", resource.id)}
        >
            Upload image
        </Button>
        <Button
            variant="outline"
            onclick={() => actions.edit("icon-link", resource.id)}
        >
            Use a link
        </Button>
    </div>
</div>
<!-- Buckets and sandboxes are tied to where they were created, so they never move. -->
{#if !isBucket && resource.type !== "sandbox" && !isInternal && shows("project", "move", "copy", "duplicate")}
    <div>
        <SettingsTitle
            text={"Project"}
            description={`Move it to another project, or copy its configuration into one. A deployed resource can't move ${resource.type === "manifests" ? "at all, since its namespace belongs to this project" : "to another cluster"}.`}
        />
        <div class="mt-3 flex flex-wrap gap-2">
            <Button
                variant="outline"
                onclick={() => actions.edit("duplicate", resource.id)}
            >
                Duplicate
            </Button>
            <Button
                variant="outline"
                onclick={() => actions.edit("move", resource.id)}
            >
                Move to project
            </Button>
            <Button
                variant="outline"
                onclick={() => actions.edit("copy", resource.id)}
            >
                Copy to project
            </Button>
        </div>
    </div>
{/if}
