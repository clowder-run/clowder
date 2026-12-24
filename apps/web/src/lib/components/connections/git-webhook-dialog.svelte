<!-- What a repository's push webhook needs, for servers Clowder can't add it to by itself. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import ConnectionField from "$lib/components/clusters/connection-field.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        Dialog,
        DialogContent,
        DialogDescription,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { createQuery } from "@tanstack/svelte-query";

    let {
        connectionId,
        open = $bindable(false),
    }: { connectionId: string; open: boolean } = $props();

    const query = createQuery(() =>
        orpc.connections.webhook.queryOptions({
            input: { connectionId },
            enabled: open,
        }),
    );
</script>

<Dialog bind:open>
    <DialogContent>
        <DialogHeader>
            <DialogTitle>Push webhook</DialogTitle>
            <DialogDescription>
                Clowder adds it by itself when you turn on auto
                deploy. If it can't, add a push webhook with the
                content type <span class="font-mono">
                    application/json
                </span>
                to your repository.
            </DialogDescription>
        </DialogHeader>
        <DialogPanel>
            {#if query.isError}
                <Alert variant="error">
                    <AlertDescription>
                        {query.error.message}
                    </AlertDescription>
                </Alert>
            {:else}
                <Skeleton
                    loading={query.isPending}
                    label="Loading webhook"
                >
                    <div class="space-y-4">
                        <ConnectionField
                            label="Target URL"
                            value={query.data?.url ?? ""}
                        />
                        <ConnectionField
                            label="Secret"
                            value={query.data?.secret ?? ""}
                            secret
                        />
                    </div>
                </Skeleton>
            {/if}
        </DialogPanel>
    </DialogContent>
</Dialog>
