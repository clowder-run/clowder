<script lang="ts">
    import { goto } from "$app/navigation";
    import { page } from "$app/state";
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import { useEnvironment } from "$lib/components/canvas/environment.svelte";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import { buttonVariants } from "$lib/components/ui/button";
    import {
        Menu,
        MenuGroup,
        MenuGroupLabel,
        MenuItem,
        MenuLinkItem,
        MenuPopup,
        MenuSeparator,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { toastManager } from "$lib/components/ui/toast";
    import {
        streamErrorToast,
        subscribeToStream,
    } from "$lib/deployments/stream";
    import ArrowsClockwise from "$lib/lunicons/Refresh2Icon.svelte";
    import GitPullRequest from "$lib/lunicons/PullRequestIcon.svelte";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import ChevronDown from "$lib/lunicons/ChevronDownIcon.svelte";
    import PencilSimple from "$lib/lunicons/EditIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import Trash from "$lib/lunicons/TrashIcon.svelte";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { watch } from "runed";
    import EnvironmentDialog from "./environment-dialog.svelte";
    import PreviewsDialog from "./previews-dialog.svelte";

    const projectId = $derived(page.params.projectId ?? "");

    const environment = useEnvironment();

    const environmentsQuery = createQuery(() =>
        orpc.environments.listEnvironments.queryOptions({
            input: { projectId },
            enabled: projectId.length > 0,
        }),
    );

    const environments = $derived(environmentsQuery.data ?? []);

    // Production has the project's id and is what the canvas shows without `?env=`.
    const current = $derived(
        environments.find(
            (candidate) =>
                candidate.id === (environment.current ?? projectId),
        ),
    );

    const parent = $derived(
        environments.find(
            (candidate) => candidate.id === current?.parentId,
        ),
    );

    const hrefOf = (id: string) =>
        `${page.url.pathname}${id === projectId ? "" : `?env=${id}`}`;

    let open = $state(false);

    let dialogOpen = $state(false);

    let renaming = $state(false);

    let previewsOpen = $state(false);

    let deleteOpen = $state(false);

    watch(
        () => page.url.href,
        () => {
            open = false;
        },
    );

    watch(
        () => projectId,
        (projectId) => {
            if (!projectId) return;

            const queryKey =
                orpc.environments.listEnvironments.queryKey({
                    input: { projectId },
                });

            const streamToast = streamErrorToast();

            // Kept across reconnects, so what changed meanwhile is noticed too.
            let known: typeof environments | undefined;

            const stop = subscribeToStream(
                (signal) =>
                    streamToast.connected(
                        client.environments.watchEnvironments(
                            { projectId },
                            { signal },
                        ),
                    ),
                (latest) => {
                    const previous = known;
                    known = latest;

                    // A fetch still under way may predate this list.
                    void queryClient
                        .cancelQueries({ queryKey })
                        .then(() =>
                            queryClient.setQueryData(
                                queryKey,
                                latest,
                            ),
                        );

                    const has = (list: typeof latest, id: string) =>
                        list.some((item) => item.id === id);

                    for (const { id, name } of latest)
                        if (previous && !has(previous, id))
                            toastManager.add({
                                type: "success",
                                title: `Environment ${name} created`,
                            });

                    // On the first list too: it may be gone since the page loaded.
                    const shown = environment.current ?? projectId;

                    if (!has(latest, shown)) {
                        const name = previous?.find(
                            ({ id }) => id === shown,
                        )?.name;

                        // Production always exists; it's only missing for someone who can't see it.
                        if (shown !== projectId)
                            toastManager.add({
                                type: "info",
                                title: `${name ? `Environment ${name}` : "This environment"} no longer exists`,
                            });

                        const next =
                            latest.find(
                                ({ id }) => id === projectId,
                            ) ?? latest[0];

                        if (next) void goto(hrefOf(next.id));
                    }
                },
                streamToast.show,
            );

            return () => {
                stop();
                streamToast.clear();
            };
        },
    );

    const sync = createMutation(() =>
        orpc.environments.syncEnvironment.mutationOptions({
            onSuccess: async () => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.resources.key(),
                });
                toastManager.add({
                    type: "success",
                    title: `Pulled ${parent?.name ?? "the parent"}'s changes`,
                    description:
                        "Apply them from the canvas to deploy.",
                });
            },
            onError: (error) =>
                toastManager.add({
                    type: "error",
                    title: "Sync failed",
                    description: error.message,
                }),
        }),
    );

    const remove = createMutation(() =>
        orpc.environments.deleteEnvironment.mutationOptions({
            onSuccess: async () => {
                deleteOpen = false;
                await queryClient.invalidateQueries({
                    queryKey: orpc.environments.key(),
                });
                await goto(hrefOf(projectId));
            },
        }),
    );

    function openDialog(rename: boolean) {
        renaming = rename;
        open = false;
        dialogOpen = true;
    }
</script>

<!-- Keeps its width up to half the row; the project name truncates first. -->
<Menu bind:open>
    <MenuTrigger
        class={buttonVariants({
            variant: "ghost",
            size: "sm",
            class: "max-w-1/2 gap-1.5 font-medium text-muted-foreground data-popup-open:bg-accent",
        })}
        aria-label="Switch environment"
    >
        <span class="truncate">{current?.name ?? "production"}</span>
        <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
    </MenuTrigger>
    <MenuPopup align="start" class="min-w-56">
        <MenuGroup>
            <MenuGroupLabel>Environments</MenuGroupLabel>
            {#each environments as candidate (candidate.id)}
                <MenuLinkItem href={hrefOf(candidate.id)}>
                    <span class="min-w-0 flex-1 truncate">
                        {candidate.name}
                    </span>
                    {#if candidate.id === current?.id}
                        <Check
                            class="size-4"
                            aria-label="Current environment"
                        />
                    {/if}
                </MenuLinkItem>
            {/each}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem onclick={() => openDialog(false)}>
            <Plus aria-hidden="true" />
            New environment
        </MenuItem>
        <MenuItem
            onclick={() => {
                open = false;
                previewsOpen = true;
            }}
        >
            <GitPullRequest aria-hidden="true" />
            Pull request previews
        </MenuItem>
        {#if current && current.id !== projectId}
            {#if parent && !current.isPreview}
                <MenuItem
                    disabled={sync.isPending}
                    onclick={() =>
                        sync.mutate({
                            projectId,
                            environmentId: current.id,
                        })}
                >
                    <ArrowsClockwise aria-hidden="true" />
                    Sync from {parent.name}
                </MenuItem>
            {/if}
            <MenuItem onclick={() => openDialog(true)}>
                <PencilSimple aria-hidden="true" />
                Rename
            </MenuItem>
            <MenuItem
                variant="destructive"
                onclick={() => {
                    remove.reset();
                    open = false;
                    deleteOpen = true;
                }}
            >
                <Trash aria-hidden="true" />
                Delete
            </MenuItem>
        {/if}
    </MenuPopup>
</Menu>

<EnvironmentDialog
    bind:open={dialogOpen}
    {projectId}
    {environments}
    renaming={renaming ? current : undefined}
/>

<PreviewsDialog bind:open={previewsOpen} {projectId} {environments} />

{#if current}
    <ConfirmDialog
        bind:open={deleteOpen}
        title={`Delete ${current.name}?`}
        description="Every resource's services in this environment are removed from the cluster and the environment is deleted. Volumes its resources use stay on the cluster. Delete its buckets, sandboxes and volume cards first; deleting a volume card deletes its data. This can't be undone."
        confirmLabel="Delete environment"
        pending={remove.isPending}
        error={remove.error?.message ?? ""}
        onconfirm={() =>
            remove.mutate({ projectId, environmentId: current.id })}
    />
{/if}
