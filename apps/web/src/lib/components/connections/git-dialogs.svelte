<!-- Adding, changing and deleting a Git connection, opened from the URL on the pages that show them. -->
<script lang="ts" module>
    import { goto, onNavigate } from "$app/navigation";
    import { page } from "$app/state";
    import {
        connectionDialogParsers,
        connectionDialogUrl,
        gitProviderLabels,
        type ConnectionDialog as DialogName,
        type GitProvider,
    } from "$lib/params/git-query-params";

    const quietly = { noScroll: true, keepFocus: true };

    export function openGitDialog(
        dialog: DialogName,
        connectionId: string | null = null,
    ) {
        return goto(
            connectionDialogUrl(page.url, dialog, connectionId),
            quietly,
        );
    }

    /** Opens the form past its first step, for a provider picked on the page. */
    export function addGitConnection(provider: GitProvider) {
        const url = new URL(page.url);

        url.searchParams.set("provider", provider);
        url.searchParams.set("name", gitProviderLabels[provider]);

        return goto(
            connectionDialogUrl(url, "add-connection"),
            quietly,
        );
    }
</script>

<script lang="ts">
    import ConnectionDialog from "$lib/components/connections/connection-dialog.svelte";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import {
        Alert,
        AlertAction,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import { toastManager } from "$lib/components/ui/toast";
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { useQueryStates } from "nuqs-svelte";
    import { onDestroy, untrack } from "svelte";

    const params = useQueryStates(connectionDialogParsers, {
        history: "replace",
        shallow: true,
        scroll: false,
    });

    const routeId = untrack(() => page.route.id);

    let leaving = false;

    const connectionsQuery = createQuery(() =>
        orpc.connections.list.queryOptions(),
    );

    const resourcesQuery = createQuery(() =>
        orpc.connections.listResources.queryOptions(),
    );

    const connection = $derived(
        connectionsQuery.data?.connections.find(
            ({ id }) => id === params.edit.current,
        ) ?? null,
    );

    const adding = $derived(
        params.dialog.current === "add-connection",
    );

    const editing = $derived(
        params.dialog.current === "edit-connection",
    );

    const deleting = $derived(
        params.dialog.current === "delete-connection",
    );

    const missing = $derived(
        connectionsQuery.isSuccess &&
            (editing || deleting) &&
            !connection,
    );

    // Those that keep it from being deleted, as far as the viewer may see them.
    const attached = $derived(
        resourcesQuery.data?.filter(
            ({ connectionId }) => connectionId === connection?.id,
        ).length ?? 0,
    );

    onNavigate((navigation) => {
        leaving = navigation.to?.route.id !== routeId;
    });

    onDestroy(() => {
        leaving = true;
    });

    async function close(saved = false) {
        if (leaving || page.route.id !== routeId) return;

        // goto keeps the mounted form's navigation guard alive until navigation is approved.
        // The guard may cancel it, which leaves the URL and the form intact.
        await goto(connectionDialogUrl(page.url, null, null, saved), {
            ...quietly,
            replaceState: true,
        }).catch(() => {});
    }

    async function saved(connectionId: string) {
        if (leaving) return;

        toastManager.add({
            type: "success",
            title: "Git connection saved",
        });

        if (connection) await close(true);
        // Replaced, so Back doesn't return to the finished form.
        else
            await goto(`/git/${connectionId}`, {
                replaceState: true,
            });
    }

    const removeState = createMutation(() =>
        orpc.connections.delete.mutationOptions({
            onSuccess: async () => {
                // First, since the connection's own page has nothing to show anymore.
                await goto("/git", { replaceState: true });
                await queryClient.invalidateQueries({
                    queryKey: orpc.connections.list.queryKey(),
                });
            },
        }),
    );
</script>

{#if missing}
    <Alert variant="error" class="mb-4">
        <AlertDescription>
            This connection is unavailable. It may have been deleted
            or belong to another organization.
        </AlertDescription>
        <AlertAction>
            <Button
                size="sm"
                variant="outline"
                onclick={() => close(true)}
            >
                Dismiss
            </Button>
        </AlertAction>
    </Alert>
{/if}

{#if connectionsQuery.data && (adding || (editing && connection))}
    {@const { organizationId, oauthProviders } =
        connectionsQuery.data}
    {#key `${organizationId}:${adding ? "" : connection?.id}`}
        <ConnectionDialog
            connection={adding ? null : connection}
            {organizationId}
            {oauthProviders}
            ondone={saved}
            oncancel={() => close()}
        />
    {/key}
{/if}

<ConfirmDialog
    bind:open={
        () => deleting && connection !== null,
        (open) => {
            if (open) return;
            removeState.reset();
            void close(true);
        }
    }
    title="Delete {connection?.name ?? 'connection'}?"
    description={attached
        ? `${attached} ${attached === 1 ? "resource deploys" : "resources deploy"} from it. Disconnect ${attached === 1 ? "it" : "them"} from Git first.`
        : "Clowder forgets its credentials. Nothing changes on the Git server."}
    confirmLabel="Delete connection"
    disabled={attached > 0}
    pending={removeState.isPending}
    error={removeState.error?.message ?? ""}
    onconfirm={() => {
        if (connection)
            removeState.mutate({ connectionId: connection.id });
    }}
/>
