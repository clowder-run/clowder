<script lang="ts">
    import { goto } from "$app/navigation";
    import { orpc, queryClient } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import { createMutation } from "@tanstack/svelte-query";
    import { watch } from "runed";

    let {
        open = $bindable(false),
        connection,
    }: {
        open: boolean;
        connection:
            | {
                  id: string;
                  name: string;
                  version: number;
                  /** How many there are. */
                  buckets: number;
              }
            | undefined;
    } = $props();

    const removeState = createMutation(() =>
        orpc.s3.remove.mutationOptions({
            onSuccess: async () => {
                // First, since the connection's own page has nothing to show anymore.
                await goto("/s3", { replaceState: true });
                await queryClient.invalidateQueries({
                    queryKey: orpc.s3.list.queryKey(),
                });
            },
        }),
    );

    watch(
        () => open,
        () => removeState.reset(),
    );

    const buckets = $derived(connection?.buckets ?? 0);
</script>

<ConfirmDialog
    bind:open
    title="Delete {connection?.name ?? 'connection'}?"
    description={buckets
        ? `Clowder needs its credentials to manage its ${buckets === 1 ? "bucket" : `${buckets} buckets`}. Delete ${buckets === 1 ? "it" : "them"} first.`
        : "Clowder forgets this connection and its credentials. Nothing is deleted at the provider."}
    confirmLabel="Delete connection"
    disabled={buckets > 0}
    pending={removeState.isPending}
    error={removeState.error?.message ?? ""}
    onconfirm={() => {
        if (connection)
            removeState.mutate({
                connectionId: connection.id,
                version: connection.version,
            });
    }}
/>
