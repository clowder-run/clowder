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
    import { Field } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Switch } from "$lib/components/ui/switch";
    import {
        ToggleGroup,
        ToggleGroupItem,
    } from "$lib/components/ui/toggle-group";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";

    let {
        clusterId,
        onclose,
        onadded,
    }: {
        clusterId: string;
        onclose: () => void;
        onadded?: (bucketId: string) => void;
    } = $props();

    const connectionsQuery = createQuery(() =>
        orpc.s3.list.queryOptions(),
    );

    const connections = $derived(connectionsQuery.data ?? []);

    let picked = $state("");

    const connection = $derived(
        connections.find(({ id }) => id === picked) ?? connections[0],
    );

    let existing = $state(false);

    let name = $state("");

    let isDefault = $state(false);

    // Keys limited to one bucket can only use that one.
    const only = $derived(connection?.bucket ?? null);

    const addState = createMutation(() =>
        orpc.backups.addBucket.mutationOptions({
            onSuccess: async ({ id }) => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.backups.key(),
                });
                onadded?.(id);
                onclose();
            },
        }),
    );

    function submit(event: SubmitEvent) {
        event.preventDefault();
        // It can open from inside another form's dialog.
        event.stopPropagation();

        if (!connection || addState.isPending) return;

        addState.mutate({
            clusterId,
            connectionId: connection.id,
            bucket: only ?? name.trim(),
            managed: !only && !existing,
            isDefault,
        });
    }
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open && !addState.isPending) onclose();
        }
    }
>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>Add backup bucket</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="add-backup-bucket"
                class="space-y-4"
                aria-busy={addState.isPending}
                onsubmit={submit}
            >
                {#if addState.error ?? connectionsQuery.error}
                    <Alert variant="error" role="alert">
                        <AlertDescription>
                            {(
                                addState.error ??
                                connectionsQuery.error
                            )?.message}
                        </AlertDescription>
                    </Alert>
                {/if}
                {#if connectionsQuery.isSuccess && !connections.length}
                    <p class="text-sm text-muted-foreground">
                        Add an
                        <a
                            class="text-foreground underline underline-offset-2"
                            href="/s3"
                        >
                            S3 connection
                        </a>
                        first.
                    </p>
                {:else}
                    <Field>
                        <Label for="backup-connection" required>
                            S3 connection
                        </Label>
                        <Select
                            value={connection?.id ?? ""}
                            items={connections.map(
                                ({ id, name }) => ({
                                    value: id,
                                    label: name,
                                }),
                            )}
                            disabled={addState.isPending ||
                                connectionsQuery.isPending}
                            onValueChange={(value) =>
                                (picked = value ?? picked)}
                        >
                            <SelectTrigger id="backup-connection">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {#each connections as item (item.id)}
                                    <SelectItem
                                        value={item.id}
                                        label={item.name}
                                    >
                                        {item.name}
                                    </SelectItem>
                                {/each}
                            </SelectContent>
                        </Select>
                    </Field>
                    {#if connection?.provider === "generic" && !only}
                        <Alert variant="warning">
                            <AlertDescription>
                                Every machine that backs up gets this
                                connection's keys, which open all its
                                buckets. Keys limited to one bucket
                                are safer.
                            </AlertDescription>
                        </Alert>
                    {/if}
                    {#if !only}
                        <ToggleGroup
                            variant="outline"
                            size="sm"
                            aria-label="Bucket"
                            value={[existing ? "existing" : "new"]}
                            onValueChange={(next) => {
                                if (next[0])
                                    existing = next[0] === "existing";
                            }}
                        >
                            <ToggleGroupItem value="new">
                                New bucket
                            </ToggleGroupItem>
                            <ToggleGroupItem value="existing">
                                Existing bucket
                            </ToggleGroupItem>
                        </ToggleGroup>
                    {/if}
                    <Field>
                        <Label for="backup-bucket-name" required>
                            Bucket name
                        </Label>
                        <Input
                            id="backup-bucket-name"
                            class="font-mono"
                            autocomplete="off"
                            spellcheck={false}
                            required
                            readonly={only !== null}
                            disabled={addState.isPending}
                            bind:value={
                                () => only ?? name,
                                (value) => (name = value)
                            }
                        />
                    </Field>
                    <label
                        class="flex cursor-pointer items-center justify-between gap-4 text-sm font-medium"
                    >
                        Use by default
                        <Switch
                            checked={isDefault}
                            disabled={addState.isPending}
                            onCheckedChange={(next) =>
                                (isDefault = next)}
                        />
                    </label>
                {/if}
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                disabled={addState.isPending}
                onclick={onclose}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="add-backup-bucket"
                disabled={!connection}
                loading={addState.isPending}
            >
                Add bucket
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
