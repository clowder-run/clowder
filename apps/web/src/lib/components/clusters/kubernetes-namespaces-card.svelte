<!-- The namespaces a Kubernetes cluster is limited to, what uses each, and the dialog editing them. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        bindNamespacesCommand,
        MAX_NAMESPACES,
        parseNamespaces,
        unbindNamespacesCommand,
    } from "$lib/kubernetes-connect";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { watch } from "runed";
    import ConnectionField from "./connection-field.svelte";
    import NamespacesInput from "./namespaces-input.svelte";

    let {
        clusterId,
        open = $bindable(),
    }: { clusterId: string; open: boolean } = $props();

    const query = createQuery(() =>
        orpc.cluster.listNamespaces.queryOptions({
            input: { clusterId },
        }),
    );

    const update = createMutation(() =>
        orpc.cluster.setNamespaces.mutationOptions({
            onSuccess: async () => {
                revoke = unbindNamespacesCommand(
                    removed.map(({ name }) => name),
                );
                await queryClient.invalidateQueries({
                    queryKey: orpc.cluster.key(),
                });

                if (!revoke) open = false;
            },
        }),
    );

    let text = $state("");

    // Once saved: what takes away the access to the namespaces this removed.
    let revoke = $state("");

    const current = $derived(query.data ?? []);

    const next = $derived(parseNamespaces(text));

    const added = $derived(
        next.names.filter(
            (name) => !current.some((entry) => entry.name === name),
        ),
    );

    const removed = $derived(
        current.filter(({ name }) => !next.names.includes(name)),
    );

    const stillUsed = $derived(
        removed.find(({ usedBy }) => usedBy !== null),
    );

    const canSubmit = $derived(
        next.names.length > 0 &&
            next.names.length <= MAX_NAMESPACES &&
            next.invalid.length === 0 &&
            !stillUsed &&
            added.length + removed.length > 0 &&
            !update.isPending,
    );

    // The URL can open the dialog before the namespaces load. Derived, so a refetch while it's open
    // doesn't run the watcher, which would undo what was typed.
    const ready = $derived(open && query.data !== undefined);

    watch(
        () => ready,
        () => {
            if (!ready) return;
            text = current.map(({ name }) => name).join(", ");
            revoke = "";
            update.reset();
        },
    );

    function submit(event: SubmitEvent) {
        event.preventDefault();

        if (canSubmit)
            update.mutate({ clusterId, namespaces: next.names });
    }
</script>

<Frame class="min-w-0">
    <FrameHeader
        class="flex-row items-center justify-between gap-3 px-2.5 py-2"
    >
        <FrameTitle>Namespaces</FrameTitle>
        <Button
            size="sm"
            variant="outline"
            onclick={() => (open = true)}
        >
            Edit
        </Button>
    </FrameHeader>
    <FramePanel class="p-4">
        {#if query.isPending}
            <Skeleton loading label="Loading namespaces">
                <p class="text-sm">app-production</p>
            </Skeleton>
        {:else if query.isError}
            <Alert variant="error">
                <AlertDescription>
                    Unable to load the namespaces: {query.error
                        .message}
                </AlertDescription>
            </Alert>
        {:else}
            <ul class="space-y-2 text-sm">
                {#each current as { name, usedBy } (name)}
                    <li
                        class="flex items-baseline justify-between gap-4"
                    >
                        <span class="truncate" title={name}>
                            {name}
                        </span>
                        <span
                            class="truncate text-xs text-muted-foreground"
                            title={usedBy}
                        >
                            {usedBy ?? "Free"}
                        </span>
                    </li>
                {/each}
            </ul>
        {/if}
    </FramePanel>
</Frame>

<Dialog bind:open>
    <DialogContent>
        <DialogHeader>
            <DialogTitle>Edit namespaces</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="namespaces-form"
                method="POST"
                onsubmit={submit}
                class="space-y-4"
                aria-busy={update.isPending}
            >
                {#if update.error}
                    <Alert variant="error">
                        <AlertDescription>
                            {update.error.message}
                        </AlertDescription>
                    </Alert>
                {/if}
                {#if revoke}
                    <ConnectionField
                        label="Saved. Run this to take away Clowder's access"
                        value={revoke}
                    />
                {:else}
                    <NamespacesInput
                        bind:value={text}
                        disabled={update.isPending ||
                            query.data === undefined}
                        hint="Existing ones, separated by commas."
                    />
                    {#if stillUsed}
                        <Alert variant="warning">
                            <AlertDescription>
                                {stillUsed.name} is used by {stillUsed.usedBy},
                                so it can't be removed.
                            </AlertDescription>
                        </Alert>
                    {:else if added.length > 0 && next.names.length <= MAX_NAMESPACES && next.invalid.length === 0}
                        <ConnectionField
                            label="Run this before saving, to let Clowder in"
                            value={bindNamespacesCommand(added)}
                        />
                    {/if}
                {/if}
            </form>
        </DialogPanel>
        <DialogFooter>
            {#if revoke}
                <Button onclick={() => (open = false)}>Done</Button>
            {:else}
                <Button
                    variant="outline"
                    disabled={update.isPending}
                    onclick={() => (open = false)}
                >
                    Cancel
                </Button>
                <Button
                    type="submit"
                    form="namespaces-form"
                    loading={update.isPending}
                    disabled={!canSubmit}
                >
                    Save
                </Button>
            {/if}
        </DialogFooter>
    </DialogContent>
</Dialog>
